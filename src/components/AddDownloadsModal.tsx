import { useCallback, useId, useState, useEffect, useMemo, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  useDownloadStore,
  currentDownloadLifecycleGeneration,
  getSiteLogin,
  getProxyArgs,
  type AddDownloadAction,
  type DownloadDraft,
  type PendingAddRequestContext
} from '../store/useDownloadStore';
import { beginDownloadWork } from '../store/downloadWorkBarrier';
import { useSettingsStore } from '../store/useSettingsStore';
import type { DownloadItem } from '../bindings/DownloadItem';
import { downloadGroupOptions, type DownloadGroup } from '../utils/downloadGroups';
import type { MediaPlaylistMetadata } from '../bindings/MediaPlaylistMetadata';
import { FolderPlus, Save, Settings, Shield, RefreshCw, FileText, HardDrive, Database, Link, ArrowRight, Play, ChevronDown, ChevronRight, Video, Film, Music, Copy, type LucideIcon } from 'lucide-react';
import { open } from '@tauri-apps/plugin-dialog';
import { writeText as writeClipboardText } from '@tauri-apps/plugin-clipboard-manager';
import { invokeCommand as invoke } from '../ipc';
import { DuplicateResolutionModal, DuplicateConflict } from './DuplicateResolutionModal';
import { AddDownloadPreviewRow } from './AddDownloadPreviewRow';
import { isUsenetReference, canonicalizeDownloadFileName, categoryForFileName, downloadFileNameWithSuffix, downloadFileNamesMatch, downloadMediaKindsMatch, headerNameHasCredentialMaterial, isDirectMediaManifestUrl, isHttpMediaRouteUrl, isMediaUrl, isValidTorrentExcludeTrackerList, isValidTorrentTrackerList, MAX_TORRENT_STOP_TIMEOUT, MAX_TORRENT_TRACKER_INTERVAL, MAX_TORRENT_TRACKER_TIMEOUT, normalizeSpeedLimitForBackend, normalizeTorrentWebSeedDrafts, normalizeTorrentTrackerInterval, normalizeTorrentTrackerTimeout, serializeTorrentPreviewPriority, TORRENT_ENCRYPTION_POLICY_DISABLED, TORRENT_ENCRYPTION_POLICY_FORCE_ENCRYPTION, TORRENT_ENCRYPTION_POLICY_REQUIRE_CRYPTO, type MediaMode, type TorrentEncryptionPolicy, type TorrentFileAllocation } from '../utils/downloads';
import { fetchMediaMetadataDeduped, fetchMediaPlaylistMetadataDeduped } from '../utils/mediaMetadata';
import {
  expandTilde,
  resolveCategoryDestination,
  deriveBatchFolderName,
  resolveDownloadFilePath,
  resolveSubfolderDestination,
  sanitizeBatchFolderName,
  downloadLocationEquals,
  resolveInitialAddWindowLocation,
  runAddWindowFolderPrompt
} from '../utils/downloadLocations';
import { getCategoryDisplayName } from '../utils/downloadCategories';
import { getCategoryVisual } from './categoryIcons';
import { getPlatformInfo } from '../utils/platform';
import { normalizeAndValidateMirrors } from '../utils/url';
import { isTransferLocked } from '../utils/downloadActions';
import { useToast } from '../contexts/ToastContext';
import { useTranslation } from 'react-i18next';
import { localeDirection, localePluralVariant, resolveAppLocale } from '../i18n/locales';
import {
  canSubmitMetadataRows,
  applyMediaModeToRow,
  appendRequestUrlsAfterVersion,
  buildMediaModesBySourceUrl,
  buildSelectedBySourceUrl,
  commonMediaFormatsForRows,
  commonMediaQualitiesForRows,
  durableDownloadUrl,
  mediaFileNameForSelectedFormat,
  mediaFormatForFormat,
  mediaQualityForFormat,
  mediaQualityForRow,
  mediaTypeForFormat,
  mediaFormatSelectorForRow,
  metadataSummaryState,
  playlistFilePrefix,
  reconcileDownloadRows,
  refreshFailedMetadataRows,
  isMagnetUrl,
  isLocalNzbPath,
  normalizeLocalNzbPath,
  mediaOptionsFromDefaults,
  selectPreferredMediaFormatIndex,
  isAddDownloadMetadataLoading,
  isAddDownloadMetadataError,
  isMetadataRefreshableRow,
  selectExactMediaSelection,
  canUseYtDlpDefaultMediaFormat,
  isYtDlpDefaultMediaFormatSelected,
  selectYtDlpDefaultMediaFormat,
  classifyMediaMetadataError,
  tokenizeAddInputUrls,
  updateRowIfCurrent,
  type AddDownloadDraftRow,
  type MediaSelection
} from '../utils/addDownloadMetadata';
import { isTopmostModal, useModalFocus } from '../hooks/useModalFocus';
import { TorrentWebSeedEditor } from './TorrentWebSeedEditor';
import { MediaOptionsPanel, createEmptyMediaOptions } from './MediaOptionsPanel';
import { copyTorrentFilePath as writeTorrentFilePath } from '../utils/torrentFilePath';
import { extractMagnetInfoHash } from '../utils/url';
import {
  duplicateDownloadIdentityMatches,
  unmanagedReplacementFingerprintMatches
} from '../utils/duplicateResolution';

const formatBytes = (bytes: number) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.max(0, Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
};

const normalizeComparableUrl = (rawUrl: string) => {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('/') || /^[a-z]:[\\/]/i.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed)) return trimmed;
  try {
    return new URL(trimmed).href;
  } catch {
    return trimmed;
  }
};

const urlsHaveDifferentOrigins = (sourceUrl: string, targetUrl: string) => {
  try {
    const source = new URL(sourceUrl);
    const target = new URL(targetUrl);
    return source.protocol !== target.protocol
      || source.hostname.toLowerCase() !== target.hostname.toLowerCase()
      || source.port !== target.port;
  } catch {
    return false;
  }
};

const cookieScopeForUrl = (context: PendingAddRequestContext | undefined, targetUrl: string) => {
  if (!context?.cookieScopes?.length) return '';
  try {
    const target = new URL(targetUrl);
    const scopes = context.cookieScopes.flatMap(scope => {
      try {
        return [{ url: new URL(scope.url), cookies: scope.cookies.trim() }];
      } catch {
        return [];
      }
    });
    const exact = scopes.find(scope => scope.url.origin === target.origin);
    if (exact) return exact.cookies;
    if (target.protocol !== 'https:' || target.port || !target.hostname.endsWith('.googleusercontent.com')) {
      return '';
    }
    return scopes.find(scope => scope.url.origin === 'https://googleusercontent.com')?.cookies || '';
  } catch {
    return '';
  }
};

const isGoogleAuthenticatedCaptureUrl = (rawUrl: string) => {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    return hostname === 'mail.google.com'
      || hostname === 'drive.google.com'
      || hostname === 'drive.usercontent.google.com'
      || hostname === 'accounts.google.com'
      || hostname === 'googleusercontent.com'
      || hostname.endsWith('.googleusercontent.com');
  } catch {
    return false;
  }
};

const mediaHeadersWithoutCredentialMaterial = (rawHeaders: string): string => rawHeaders
  .split(/\r?\n/)
  .filter(line => {
    const separator = line.indexOf(':');
    return separator > 0 && !headerNameHasCredentialMaterial(line.slice(0, separator));
  })
  .join('\n')
  .trim();

const extensionHeaders = (context: PendingAddRequestContext | undefined, media = context?.media === true) => [
  context?.referer ? `Referer: ${context.referer.replace(/[\r\n]/g, '')}` : '',
  media ? mediaHeadersWithoutCredentialMaterial(context?.headers || '') : context?.headers
].filter(Boolean).join('\n');

type PendingConfirmDialogState =
  | { kind: 'discard'; message: string }
  | { kind: 'torrent-remove-unselected'; message: string; action: AddDownloadAction };

type SubmissionOptionsSnapshot = {
  useDedicatedFolder: boolean;
  dedicatedFolderName: string;
  mirrorTargetSourceUrl?: string;
  normalizedMirrors?: string;
};

const AddModalConfirmDialog = ({
  title,
  message,
  cancelLabel,
  continueLabel,
  onCancel,
  onConfirm,
}: {
  title: string;
  message: string;
  cancelLabel: string;
  continueLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
}) => {
  const dialogRef = useModalFocus(true);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopmostModal(dialogRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [dialogRef, onCancel]);

  return (
    <div
      className="app-modal-backdrop fixed inset-0 z-[70] flex items-center justify-center p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        data-modal-surface="true"
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="w-full max-w-md rounded-xl border border-border-color bg-surface-overlay p-5 shadow-2xl backdrop-blur-xl outline-none"
      >
        <h2 id={titleId} className="mb-2 text-base font-semibold text-text-primary">{title}</h2>
        <p id={descriptionId} className="text-sm leading-relaxed text-text-primary">{message}</p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            className="app-button px-3 py-1.5 text-sm"
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className="app-button app-button-primary px-3 py-1.5 text-sm"
            onClick={onConfirm}
          >
            {continueLabel}
          </button>
        </div>
      </div>
    </div>
  );
};

export const AddDownloadsModal = () => {
  const { t, i18n } = useTranslation();
  const isRtl = localeDirection(resolveAppLocale(i18n.language)) === 'rtl';
  const { addToast } = useToast();
  const {
    isAddModalOpen,
    pendingAddUrls,
    pendingAddReferer,
    pendingAddFilename,
    pendingAddHeaders,
    pendingAddCookies,
    pendingAddMediaUrls,
    pendingAddTorrentUrls,
    pendingAddBatchName,
    pendingAddRequestContexts,
    pendingAddRequestVersion,
    toggleAddModal,
    setPendingAddModalBusy,
    releasePendingAddHandoffs,
    addDownload,
    queues
  } = useDownloadStore(
    useShallow((state) => ({
      isAddModalOpen: state.isAddModalOpen,
      pendingAddUrls: state.pendingAddUrls,
      pendingAddReferer: state.pendingAddReferer,
      pendingAddFilename: state.pendingAddFilename,
      pendingAddHeaders: state.pendingAddHeaders,
      pendingAddCookies: state.pendingAddCookies,
      pendingAddMediaUrls: state.pendingAddMediaUrls,
      pendingAddTorrentUrls: state.pendingAddTorrentUrls,
      pendingAddBatchName: state.pendingAddBatchName,
      pendingAddRequestContexts: state.pendingAddRequestContexts,
      pendingAddRequestVersion: state.pendingAddRequestVersion,
      toggleAddModal: state.toggleAddModal,
      setPendingAddModalBusy: state.setPendingAddModalBusy,
      releasePendingAddHandoffs: state.releasePendingAddHandoffs,
      addDownload: state.addDownload,
      queues: state.queues,
    }))
  );
  const [usenetEnabled, setUsenetEnabled] = useState(false);
  const [remoteUsenetServer, setRemoteUsenetServer] = useState<{ server: string; username: string } | null>(null);

  useEffect(() => {
    if (!isAddModalOpen) {
      setUsenetEnabled(false);
      setRemoteUsenetServer(null);
      return;
    }
    let disposed = false;
    void invoke('get_usenet_settings').then(settings => {
      if (!disposed) {
        setUsenetEnabled(settings.enabled);
        setRemoteUsenetServer(
          settings.remoteServer
            ? { server: settings.remoteServer, username: settings.remoteUsername ?? '' }
            : null
        );
      }
    }).catch(() => {});
    return () => { disposed = true; };
  }, [isAddModalOpen]);

  const {
    baseDownloadFolder,
    categorySubfoldersEnabled,
    downloadCategories,
    rememberLastUsedDownloadDirectory,
    lastUsedDownloadDirectory,
    perServerConnections,
    keychainAccessReady,
    keychainPromptDismissed,
    showKeychainModal
  } = useSettingsStore(
    useShallow((state) => ({
      baseDownloadFolder: state.baseDownloadFolder,
      categorySubfoldersEnabled: state.categorySubfoldersEnabled,
      downloadCategories: state.downloadCategories,
      rememberLastUsedDownloadDirectory: state.rememberLastUsedDownloadDirectory,
      lastUsedDownloadDirectory: state.lastUsedDownloadDirectory,
      perServerConnections: state.perServerConnections,
      keychainAccessReady: state.keychainAccessReady,
      keychainPromptDismissed: state.keychainPromptDismissed,
      showKeychainModal: state.showKeychainModal,
    }))
  );

  const [platformOs, setPlatformOs] = useState<string>('unknown');
  useEffect(() => {
    let disposed = false;
    void getPlatformInfo()
      .then(info => {
        if (!disposed) setPlatformOs(info.os);
      })
      .catch(() => {});
    return () => { disposed = true; };
  }, []);

  const handleOpenBrowserCookieAccessSettings = useCallback(async () => {
    try {
      await invoke('open_browser_cookie_access_settings');
    } catch (error) {
      addToast({
        message: error instanceof Error ? error.message : String(error),
        variant: 'error'
      });
    }
  }, [addToast]);

  const mediaMetadataErrorLabel = (reason: AddDownloadDraftRow['metadataBlockedReason']): string => {
    switch (reason) {
      case 'cookie-file': return t($ => $.addDownloads.cookieFileInvalid);
      case 'cookie-profile': return t($ => $.addDownloads.cookieBrowserProfileInvalid);
      case 'cookie-permission':
        return t($ => platformOs === 'macos'
          ? $.addDownloads.cookieBrowserPermissionDeniedMacos
          : $.addDownloads.cookieBrowserPermissionDenied);
      case 'youtube-bot': return t($ => $.addDownloads.youtubeBotBlocked);
      case 'youtube-auth': return t($ => $.addDownloads.youtubeAuthenticationRequired);
      case 'vimeo-auth': return t($ => $.addDownloads.vimeoAuthenticationRequired);
      case 'zoom-passcode': return t($ => $.addDownloads.zoomPasscodeRequired);
      case 'youtube-po-token': return t($ => $.addDownloads.youtubePoTokenRequired);
      case 'unsafe-url': return t($ => $.addDownloads.unsafeUrl);
      default: return t($ => $.addDownloads.metadataFailed);
    }
  };

  const [urls, setUrls] = useState('');
  const urlsRef = useRef(urls);
  const [selectedItemIndex, setSelectedItemIndex] = useState<number | null>(null);
  const [parsedItems, setParsedItems] = useState<AddDownloadDraftRow[]>([]);
  const [metadataSchedulerRevision, setMetadataSchedulerRevision] = useState(0);
  const parsedItemsRef = useRef<AddDownloadDraftRow[]>([]);
  const addModalOpenRef = useRef(isAddModalOpen);
  const metadataRequestsRef = useRef(new Set<string>());
  const magnetMetadataRequestsRef = useRef(new Set<string>());
  const playlistRequestsRef = useRef(new Set<string>());
  const latestPlaylistRequestRef = useRef(new Map<string, string>());
  const cachedTorrentDraftIdsRef = useRef(new Set<string>());
  const [playlistExpansions, setPlaylistExpansions] = useState<Record<string, MediaPlaylistMetadata>>({});

  urlsRef.current = urls;
  parsedItemsRef.current = parsedItems;
  addModalOpenRef.current = isAddModalOpen;

  const cleanupDraftTorrentCache = useCallback((ids?: Iterable<string>) => {
    const idsToRemove = ids
      ? Array.from(ids)
      : Array.from(cachedTorrentDraftIdsRef.current);
    idsToRemove.forEach(id => cachedTorrentDraftIdsRef.current.delete(id));
    idsToRemove.forEach(id => {
      void invoke('remove_torrent_metadata', { id }).catch(error => {
        console.warn('Failed to remove temporary torrent metadata:', error);
      });
    });
  }, []);

  const copyTorrentFilePath = useCallback(async (path: string) => {
    try {
      await writeTorrentFilePath(path, writeClipboardText);
      addToast({ message: t($ => $.logs.copied), variant: 'success' });
    } catch (error) {
      console.warn('Failed to copy Torrent file path:', error);
      addToast({ message: t($ => $.downloadTable.copyPathFailed), variant: 'error', isActionable: true });
    }
  }, [addToast, t]);

  useEffect(() => {
    if (!isAddModalOpen) cleanupDraftTorrentCache();
  }, [cleanupDraftTorrentCache, isAddModalOpen]);

  useEffect(() => {
    const activeDraftIds = new Set<string>();
    for (const row of parsedItems) {
      if (!row.isTorrent) continue;
      activeDraftIds.add(row.torrentCacheId || row.id);
      activeDraftIds.add(`${row.id}-${row.generation}`);
      const requestContext = pendingAddRequestContexts[normalizeComparableUrl(row.sourceUrl)];
      if (requestContext?.torrentPath
        && requestContext.torrentCacheId
        && requestContext.torrentPath === row.torrentPath
        && requestContext?.torrentCacheId === row.torrentCacheId) {
        cachedTorrentDraftIdsRef.current.add(requestContext.torrentCacheId);
      }
    }
    const staleDraftIds = Array.from(cachedTorrentDraftIdsRef.current)
      .filter(id => !activeDraftIds.has(id));
    if (staleDraftIds.length > 0) cleanupDraftTorrentCache(staleDraftIds);
  }, [cleanupDraftTorrentCache, parsedItems, pendingAddRequestContexts]);

  useEffect(() => cleanupDraftTorrentCache, [cleanupDraftTorrentCache]);

  const [conflicts, setConflicts] = useState<DuplicateConflict[]>([]);
  const [showingDuplicates, setShowingDuplicates] = useState(false);
  const [pendingConfirmDialog, setPendingConfirmDialog] = useState<PendingConfirmDialogState | null>(null);
  const pendingDuplicateItemsRef = useRef<AddDownloadDraftRow[] | null>(null);
  const duplicateSnapshotVersionRef = useRef<number | null>(null);
  const pendingDuplicateOptionsRef = useRef<SubmissionOptionsSnapshot | null>(null);
  const modalRef = useModalFocus(isAddModalOpen);
  const [pendingAction, setPendingAction] = useState<AddDownloadAction>({ type: 'start-now' });
  const [pendingUseSharedDestination, setPendingUseSharedDestination] = useState(false);
  const [pendingDestinationOverrides, setPendingDestinationOverrides] = useState<Record<string | number, string>>({});
  const [resolvedLocation, setResolvedLocation] = useState('');
  const groups = useDownloadStore(state => state.groups);
  const [groupChoice, setGroupChoice] = useState('');
  const [groupName, setGroupName] = useState('');
  const [pendingGroup, setPendingGroup] = useState<Omit<DownloadGroup, 'id'> & { id?: string }>();
  const [newGroupDestination, setNewGroupDestination] = useState('');
  const groupOptions = useMemo(() => downloadGroupOptions(groups), [groups]);
  const selectedGroup = groups.find(group => `group:${group.id}` === groupChoice);
  const [isQueueMenuOpen, setIsQueueMenuOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);
  const actionMenuRef = useRef<HTMLDivElement>(null);

  // Right Form
  const [saveLocation, setSaveLocation] = useState(baseDownloadFolder);
  const [isSaveLocationManual, setIsSaveLocationManual] = useState(false);
  const [saveInDedicatedFolder, setSaveInDedicatedFolder] = useState(false);
  const [dedicatedFolderName, setDedicatedFolderName] = useState('');
  const dedicatedFolderNameEditedRef = useRef(false);
  const locationResolutionRequestRef = useRef(0);
  const folderPickerRequestRef = useRef(0);
  const pendingLastUsedDownloadDirectoryRef = useRef<string | null>(null);
  const [connections, setConnections] = useState(perServerConnections);
  const [speedLimitEnabled, setSpeedLimitEnabled] = useState(false);
  const [speedLimit, setSpeedLimit] = useState('1024');
  const [torrentSeedingEnabled, setTorrentSeedingEnabled] = useState(false);
  const [torrentSeedTime, setTorrentSeedTime] = useState('60');
  const [torrentSeedRatio, setTorrentSeedRatio] = useState('1.0');
  const [torrentUploadLimitEnabled, setTorrentUploadLimitEnabled] = useState(false);
  const [torrentUploadLimit, setTorrentUploadLimit] = useState('1024');
  const [torrentMaxPeers, setTorrentMaxPeers] = useState('');
  const [torrentPeerSpeedLimit, setTorrentPeerSpeedLimit] = useState('');
  const [torrentCheckIntegrity, setTorrentCheckIntegrity] = useState(false);
  const [torrentRemoveUnselectedFile, setTorrentRemoveUnselectedFile] = useState(false);
  const [torrentEncryptionPolicy, setTorrentEncryptionPolicy] = useState<TorrentEncryptionPolicy>(TORRENT_ENCRYPTION_POLICY_DISABLED);
  const [torrentTrackers, setTorrentTrackers] = useState('');
  const [torrentExcludeTrackers, setTorrentExcludeTrackers] = useState('');
  const [torrentTrackerConnectTimeout, setTorrentTrackerConnectTimeout] = useState('');
  const [torrentTrackerTimeout, setTorrentTrackerTimeout] = useState('');
  const [torrentTrackerInterval, setTorrentTrackerInterval] = useState('0');
  const [torrentStopTimeout, setTorrentStopTimeout] = useState('0');
  const [torrentFileAllocation, setTorrentFileAllocation] = useState<TorrentFileAllocation>('none');
  const [torrentPreviewHeadEnabled, setTorrentPreviewHeadEnabled] = useState(false);
  const [torrentPreviewHeadSize, setTorrentPreviewHeadSize] = useState('1M');
  const [torrentPreviewTailEnabled, setTorrentPreviewTailEnabled] = useState(false);
  const [torrentPreviewTailSize, setTorrentPreviewTailSize] = useState('1M');
  const torrentPreviewPriority = serializeTorrentPreviewPriority(
    torrentPreviewHeadEnabled,
    torrentPreviewHeadSize,
    torrentPreviewTailEnabled,
    torrentPreviewTailSize
  );
  const [freeSpace, setFreeSpace] = useState('Unknown');
  const freeSpaceRequestRef = useRef(0);

  const startNzbFile = async (explicitPath?: string, sendToRemote = false) => {
    if (isSubmittingRef.current) return;
    const name = sanitizeBatchFolderName(groupName);
    if (!sendToRemote && groupChoice === 'new' && !name) {
      addToast({ message: t($ => $.addDownloads.invalidDownloadGroupName), variant: 'error' });
      return;
    }
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    const request = ++folderPickerRequestRef.current;
    const requestVersionAtOpen = useDownloadStore.getState().pendingAddRequestVersion;
    let release: ReturnType<typeof beginDownloadWork> = null;
    let shouldCloseModal = false;
    try {
      // Do not mark pendingAddModalBusy while waiting on the OS file picker;
      // holding it across human interaction times out concurrent browser captures.
      const rawPath = explicitPath
        ?? await open({ multiple: false, filters: [{ name: 'NZB', extensions: ['nzb'] }] });
      if (typeof rawPath !== 'string' || request !== folderPickerRequestRef.current) return;
      const path = normalizeLocalNzbPath(rawPath);
      release = beginDownloadWork();
      if (!release) return;
      if (sendToRemote && remoteUsenetServer) {
        // Remote NZBGet RPC can span seconds on slow/unreachable hosts; do not
        // hold pendingAddModalBusy across it and time out concurrent browser
        // captures.
        const remoteId = await invoke('external_nzbget', {
          server: remoteUsenetServer.server,
          username: remoteUsenetServer.username,
          path,
        });
        const remainingAfterRemove = explicitPath
          ? tokenizeAddInputUrls(urlsRef.current).filter(token => token !== explicitPath).join('\n')
          : urlsRef.current;
        if (explicitPath) {
          const explicitKey = normalizeComparableUrl(explicitPath);
          setUrls(remainingAfterRemove);
          useDownloadStore.setState(state => {
            const nextContexts = { ...state.pendingAddRequestContexts };
            for (const key of Object.keys(nextContexts)) {
              if (normalizeComparableUrl(key) === explicitKey) {
                delete nextContexts[key];
              }
            }
            return {
              pendingAddUrls: tokenizeAddInputUrls(state.pendingAddUrls)
                .filter(token => token !== explicitPath)
                .join('\n'),
              pendingAddRequestContexts: nextContexts
            };
          });
        }
        addToast({ message: t($ => $.settings.usenet.sent, { id: remoteId }), variant: 'success' });
        const latestStore = useDownloadStore.getState();
        if (
          request === folderPickerRequestRef.current
          && latestStore.pendingAddRequestVersion === requestVersionAtOpen
          && remainingAfterRemove.trim() === ''
          && !latestStore.pendingAddUrls.trim()
        ) {
          shouldCloseModal = true;
        }
        return;
      }
      setPendingAddModalBusy(true);
      const store = useDownloadStore.getState();
      let group: DownloadGroup | undefined;
      if (groupChoice === 'new') {
        group = await store.createGroup(name, await resolveSubfolderDestination(saveLocation, name));
        setGroupChoice(`group:${group.id}`);
      } else if (groupChoice) {
        if (!selectedGroup) throw new Error(t($ => $.addDownloads.groupDestinationFailed));
        group = await store.resolveGroupForAdd(selectedGroup.id, selectedGroup.destination);
      }
      if (request !== folderPickerRequestRef.current) return;
      const imported = await invoke('import_nzb', { path });
      let accepted = false;
      try {
        accepted = await addDownload({
          ...imported,
          category: categoryForFileName(
            imported.fileName,
            false,
            useSettingsStore.getState().downloadCategories
          ),
          destination: group?.destination ?? (isSaveLocationManual ? (saveLocation.trim() || undefined) : undefined),
          groupId: group?.id,
          dateAdded: new Date().toISOString(),
          resumable: true,
        }, { type: 'start-now' });
      } catch (addError) {
        if (!useDownloadStore.getState().downloads.some(row => row.id === imported.id)) {
          await invoke('remove_download', { id: imported.id, deleteAssets: true }).catch(() => undefined);
        }
        throw addError;
      }
      if (!accepted) {
        if (!useDownloadStore.getState().downloads.some(row => row.id === imported.id)) {
          await invoke('remove_download', { id: imported.id, deleteAssets: true }).catch(() => undefined);
        }
        throw new Error(useDownloadStore.getState().downloads.find(row => row.id === imported.id)?.lastError
          || t($ => $.addDownloads.backendRejectedStart));
      }
      const remainingAfterRemove = explicitPath
        ? tokenizeAddInputUrls(urlsRef.current).filter(token => token !== explicitPath).join('\n')
        : urlsRef.current;
      if (explicitPath) {
        const explicitKey = normalizeComparableUrl(explicitPath);
        setUrls(remainingAfterRemove);
        useDownloadStore.setState(state => {
          const nextContexts = { ...state.pendingAddRequestContexts };
          for (const key of Object.keys(nextContexts)) {
            if (normalizeComparableUrl(key) === explicitKey) {
              delete nextContexts[key];
            }
          }
          return {
            pendingAddUrls: tokenizeAddInputUrls(state.pendingAddUrls)
              .filter(token => token !== explicitPath)
              .join('\n'),
            pendingAddRequestContexts: nextContexts
          };
        });
      }
      addToast({ message: t($ => $.addDownloads.addedOne), variant: 'success' });
      const latestStore = useDownloadStore.getState();
      if (
        request === folderPickerRequestRef.current
        && latestStore.pendingAddRequestVersion === requestVersionAtOpen
        && remainingAfterRemove.trim() === ''
        && !latestStore.pendingAddUrls.trim()
      ) {
        shouldCloseModal = true;
      }
    } catch (error) {
      addToast({ message: error instanceof Error ? error.message : String(error), variant: 'error' });
    } finally {
      release?.();
      if (request === folderPickerRequestRef.current) {
        isSubmittingRef.current = false;
        setIsSubmitting(false);
        flushQueuedExtensionHandoffs(shouldCloseModal);
      }
    }
  };

  const addTorrentFiles = async () => {
    try {
      const selected = await open({
        multiple: true,
        directory: false,
        title: 'Choose torrent files',
        filters: [{ name: 'Torrent', extensions: ['torrent'] }]
      });
      const paths = Array.isArray(selected)
        ? selected
        : selected
          ? [selected]
          : [];
      if (paths.length === 0) return;
      setUrls(current => [...current.split('\n').map(line => line.trim()).filter(Boolean), ...paths]
        .filter((value, index, values) => values.indexOf(value) === index)
        .join('\n'));
    } catch (error) {
      console.error('Failed to select torrent files:', error);
    }
  };

  const [useAuth, setUseAuth] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [sftpHostKeyMd, setSftpHostKeyMd] = useState('');

  const [advancedExpanded, setAdvancedExpanded] = useState(false);
  const [playlistQualityExpanded, setPlaylistQualityExpanded] = useState(true);
  const playlistMediaSelectionsRef = useRef(new Map<string, MediaSelection>());
  const [playlistMediaTypeSelections, setPlaylistMediaTypeSelections] = useState<Record<string, MediaSelection['mediaType']>>({});
  const [checksumEnabled, setChecksumEnabled] = useState(false);
  const [checksumAlgo, setChecksumAlgo] = useState('SHA-256');
  const [checksumValue, setChecksumValue] = useState('');
  const [headers, setHeaders] = useState('');
  const [cookies, setCookies] = useState('');
  const headersManuallyEditedRef = useRef(false);
  const cookiesManuallyEditedRef = useRef(false);
  const headersEditedAtVersionRef = useRef(0);
  const cookiesEditedAtVersionRef = useRef(0);
  const modalSessionRef = useRef(false);
  const observedRequestVersionRef = useRef(0);
  const [mirrorDraft, setMirrorDraft] = useState<{ sourceUrl: string; text: string }>();

  const requestContextForUrl = (url: string) =>
    pendingAddRequestContexts[normalizeComparableUrl(url)];
  const hasExtensionRequestContext = Object.keys(pendingAddRequestContexts).length > 0;
  const headersForRow = (
    sourceUrl: string,
    isMedia = false,
    mediaMode?: MediaMode,
    contextUrl = sourceUrl
  ) => {
    const context = requestContextForUrl(contextUrl);
    const automaticallyMedia = isMediaUrl(sourceUrl) || isDirectMediaManifestUrl(sourceUrl);
    // A captured media context remains a hard browser-cookie boundary even if
    // the user routes that row as a file. The row mode still controls the
    // downloader route for automatic/provider classification.
    const mediaRequestContext = context?.media === true
      || mediaMode === 'media'
      || (mediaMode !== 'file' && (isMedia || automaticallyMedia));
    if (mediaRequestContext) {
      const useManualHeaders = headersManuallyEditedRef.current
        && (!context || context.version <= headersEditedAtVersionRef.current);
      if (useManualHeaders) {
        return headers.trim();
      }
      if (!context && !hasExtensionRequestContext) {
        return headers.trim();
      }
      const raw = context ? extensionHeaders(context, true) : '';
      return mediaHeadersWithoutCredentialMaterial(raw);
    }
    if (context && (!headersManuallyEditedRef.current || context.version > headersEditedAtVersionRef.current)) {
      return extensionHeaders(context).trim();
    }
    if (headersManuallyEditedRef.current) return headers.trim();
    if (context) return extensionHeaders(context).trim();
    return hasExtensionRequestContext ? '' : headers.trim();
  };
  const cookiesForRow = (
    sourceUrl: string,
    targetUrl = sourceUrl,
    isMedia = false,
    mediaMode?: MediaMode,
    contextUrl = sourceUrl,
  ) => {
    const context = requestContextForUrl(contextUrl);
    const automaticallyMedia = isMediaUrl(sourceUrl) || isDirectMediaManifestUrl(sourceUrl);
    const mediaRequestContext = context?.media === true
      || mediaMode === 'media'
      || (mediaMode !== 'file' && (isMedia || automaticallyMedia));
    if (mediaRequestContext) {
      const useManualCookies = cookiesManuallyEditedRef.current
        && (!context || context.version <= cookiesEditedAtVersionRef.current);
      if (useManualCookies) return cookies.trim();
      if (!context && !hasExtensionRequestContext) return cookies.trim();
      return '';
    }
    if (context && (!cookiesManuallyEditedRef.current || context.version > cookiesEditedAtVersionRef.current)) {
      const scopedCookies = cookieScopeForUrl(context, targetUrl);
      if (scopedCookies) return scopedCookies;
      if (urlsHaveDifferentOrigins(sourceUrl, targetUrl)) return '';
      return context.cookies.trim();
    }
    if (cookiesManuallyEditedRef.current) return cookies.trim();
    const scopedCookies = cookieScopeForUrl(context, targetUrl);
    if (scopedCookies) return scopedCookies;
    if (context && urlsHaveDifferentOrigins(sourceUrl, targetUrl)) return '';
    if (context) return context.cookies.trim();
    return hasExtensionRequestContext ? '' : cookies.trim();
  };
  const cookieScopesForRow = (
    sourceUrl: string,
    isMedia = false,
    mediaMode?: MediaMode,
    contextUrl = sourceUrl,
  ) => {
    const context = requestContextForUrl(contextUrl);
    if (!context?.cookieScopes?.length) return undefined;
    const automaticallyMedia = isMediaUrl(sourceUrl) || isDirectMediaManifestUrl(sourceUrl);
    const mediaRequestContext = context.media === true
      || mediaMode === 'media'
      || (mediaMode !== 'file' && (isMedia || automaticallyMedia));
    if (mediaRequestContext) return undefined;
    if (cookiesManuallyEditedRef.current && context.version <= cookiesEditedAtVersionRef.current) {
      return undefined;
    }
    return context.cookieScopes;
  };
  const shouldDeferCookiesForRow = (sourceUrl: string, contextUrl = sourceUrl) =>
    !cookiesManuallyEditedRef.current
      && Boolean(requestContextForUrl(contextUrl))
      && !isGoogleAuthenticatedCaptureUrl(sourceUrl);
  const suggestedFilenameForRow = (sourceUrl: string) => {
    const context = requestContextForUrl(sourceUrl);
    if (context?.filename) return context.filename;
    return hasExtensionRequestContext ? '' : pendingAddFilename;
  };
  const requestContextUrlForRow = (row: AddDownloadDraftRow) =>
    row.playlistSourceUrl || row.sourceUrl;

  const flushQueuedExtensionHandoffs = useCallback((closeModal = false) => {
    const queued = releasePendingAddHandoffs();
    if (closeModal) {
      // The next handoff may reopen the modal before React renders the closed
      // state. Reset the local session fence synchronously so that reopen is
      // initialized as a new review session instead of appending to stale
      // parsed rows.
      modalSessionRef.current = false;
      toggleAddModal(false);
    }
    // Run these after the busy flag is cleared. The first queued handoff opens
    // a fresh modal after a completed submission, while later handoffs append
    // to that same review session.
    for (const request of queued.handoffs) {
      void useDownloadStore.getState().handleExtensionDownload(request);
    }
    // Initial handoffs establish their row contexts synchronously. Apply
    // accepted discovery updates afterward so a discovery that arrived while
    // its initial capture was queued can still upgrade the correct row.
    for (const update of queued.mediaDiscoveryUpdates) {
      void useDownloadStore.getState().handleExtensionMediaDiscoveryUpdate(update);
    }
  }, [releasePendingAddHandoffs, toggleAddModal]);

  const closeModalFromDismissAction = useCallback(() => {
    if (isSubmitting || isSubmittingRef.current || showKeychainModal) return;
    const hasPendingInput = Boolean(
      urls.trim() || pendingAddUrls.trim() || parsedItems.some(item => item.selected !== false) || headers.trim() || cookies.trim()
    );
    if (hasPendingInput) {
      setPendingConfirmDialog({
        kind: 'discard',
        message: t($ => $.addDownloads.discardSetup)
      });
      return;
    }
    toggleAddModal(false);
  }, [cookies, headers, isSubmitting, parsedItems, pendingAddUrls, showKeychainModal, t, toggleAddModal, urls]);

  useEffect(() => () => {
    modalSessionRef.current = false;
    ++folderPickerRequestRef.current;
    const storeState = useDownloadStore.getState();
    if (
      isSubmittingRef.current
      || storeState.pendingAddModalBusy
      || storeState.pendingAddHandoffs.length > 0
      || storeState.pendingAddMediaDiscoveryUpdates.length > 0
    ) {
      isSubmittingRef.current = false;
      flushQueuedExtensionHandoffs();
    }
  }, [flushQueuedExtensionHandoffs]);

  useEffect(() => {
    if (!isAddModalOpen) {
      modalSessionRef.current = false;
      ++folderPickerRequestRef.current;
      if (isSubmittingRef.current) {
        isSubmittingRef.current = false;
        setIsSubmitting(false);
        flushQueuedExtensionHandoffs();
      }
      pendingLastUsedDownloadDirectoryRef.current = null;
      setPendingConfirmDialog(null);
      setShowingDuplicates(false);
      pendingDuplicateItemsRef.current = null;
      duplicateSnapshotVersionRef.current = null;
      pendingDuplicateOptionsRef.current = null;
      setUrls('');
      setPlaylistExpansions({});
      latestPlaylistRequestRef.current.clear();
      playlistMediaSelectionsRef.current.clear();
      setPlaylistMediaTypeSelections({});
      setPlaylistQualityExpanded(true);
      return;
    }

    if (modalSessionRef.current) return;
    modalSessionRef.current = true;
    const initialUrls = pendingAddUrls || '';
    const initialUrlLines = initialUrls.split('\n').map(url => url.trim()).filter(Boolean);
    observedRequestVersionRef.current = pendingAddRequestVersion;
    const initialContext = initialUrlLines.length === 1
      ? requestContextForUrl(initialUrlLines[0])
      : undefined;

    const initialLocation = resolveInitialAddWindowLocation(
      baseDownloadFolder,
      rememberLastUsedDownloadDirectory,
      lastUsedDownloadDirectory
    );
    setSaveLocation(initialLocation.path);
    setIsSaveLocationManual(initialLocation.isManual);
    setSaveInDedicatedFolder(false);
    setGroupChoice('');
    setGroupName('');
    setPendingGroup(undefined);
    dedicatedFolderNameEditedRef.current = false;
    setDedicatedFolderName(deriveBatchFolderName(pendingAddBatchName, pendingAddReferer));
    setUrls(initialUrls);
    setParsedItems([]);
    setPlaylistExpansions({});
    // Keep active request ownership across rapid modal close/reopen cycles.
    // The promises remove their own keys in finally; clearing these sets here
    // would let stale native probes multiply beyond the concurrency bounds.
    latestPlaylistRequestRef.current.clear();
    playlistMediaSelectionsRef.current.clear();
    setPlaylistMediaTypeSelections({});
    setPlaylistQualityExpanded(true);
    setSelectedItemIndex(null);
    setPendingUseSharedDestination(false);
    setPendingDestinationOverrides({});
    setConnections(perServerConnections);
    setFreeSpace('Unknown');
    setSpeedLimitEnabled(false);
    setSpeedLimit('1024');
    setTorrentSeedingEnabled(false);
    setTorrentSeedTime('60');
    setTorrentSeedRatio('1.0');
    setTorrentUploadLimitEnabled(false);
    setTorrentUploadLimit('1024');
    setTorrentMaxPeers('');
    setTorrentPeerSpeedLimit('');
    setTorrentCheckIntegrity(false);
    setTorrentTrackers('');
    setTorrentExcludeTrackers('');
    setTorrentTrackerConnectTimeout('');
    setTorrentTrackerTimeout('');
    setTorrentTrackerInterval('0');
    setTorrentStopTimeout('0');
    setTorrentFileAllocation('none');
    setTorrentRemoveUnselectedFile(false);
    setTorrentEncryptionPolicy(TORRENT_ENCRYPTION_POLICY_DISABLED);
    setTorrentPreviewHeadEnabled(false);
    setTorrentPreviewHeadSize('1M');
    setTorrentPreviewTailEnabled(false);
    setTorrentPreviewTailSize('1M');
    setUseAuth(false);
    setUsername('');
    setPassword('');
    setSftpHostKeyMd('');
    setAdvancedExpanded(false);
    setChecksumEnabled(false);
    setChecksumAlgo('SHA-256');
    setChecksumValue('');
    const isSingleInitialMedia = initialContext?.media === true
      || (initialUrlLines.length === 1 && (isMediaUrl(initialUrlLines[0]) || isDirectMediaManifestUrl(initialUrlLines[0])));
    const initialHeaders = initialContext
      ? extensionHeaders(initialContext, isSingleInitialMedia)
      : [
      pendingAddReferer ? `Referer: ${pendingAddReferer.replace(/[\r\n]/g, '')}` : '',
      pendingAddHeaders
    ].filter(Boolean).join('\n');
    setHeaders(isSingleInitialMedia
      ? mediaHeadersWithoutCredentialMaterial(initialHeaders)
      : initialHeaders);
    headersManuallyEditedRef.current = false;
    headersEditedAtVersionRef.current = 0;
    setCookies(isSingleInitialMedia ? '' : (initialContext?.cookies || pendingAddCookies));
    cookiesManuallyEditedRef.current = false;
    cookiesEditedAtVersionRef.current = 0;
    setMirrorDraft(undefined);
    setIsQueueMenuOpen(false);
    isSubmittingRef.current = false;
    setIsSubmitting(false);
  }, [
    isAddModalOpen,
    pendingAddUrls,
    pendingAddReferer,
    pendingAddHeaders,
    pendingAddCookies,
    pendingAddMediaUrls,
    pendingAddBatchName,
    baseDownloadFolder,
    rememberLastUsedDownloadDirectory,
    lastUsedDownloadDirectory,
    perServerConnections,
    flushQueuedExtensionHandoffs
  ]);

  useEffect(() => {
    if (!isAddModalOpen || !modalSessionRef.current
      || observedRequestVersionRef.current === pendingAddRequestVersion) return;
    const observedVersion = observedRequestVersionRef.current;
    observedRequestVersionRef.current = pendingAddRequestVersion;
    // Playlist membership and entry access can depend on the handoff's
    // browser context. Re-discover only playlists whose request context
    // updated instead of wiping unrelated expanded playlists.
    const updatedSourceUrls = new Set(
      Object.entries(pendingAddRequestContexts)
        .filter(([, context]) => (context?.version ?? 0) > observedVersion)
        .map(([url]) => url)
    );
    if (updatedSourceUrls.size > 0) {
      setPlaylistExpansions(current => {
        let changed = false;
        const next: typeof current = {};
        for (const [url, expansion] of Object.entries(current)) {
          if (updatedSourceUrls.has(url)) {
            changed = true;
            latestPlaylistRequestRef.current.delete(url);
            playlistMediaSelectionsRef.current.delete(url);
          } else {
            next[url] = expansion;
          }
        }
        return changed ? next : current;
      });
      setPlaylistMediaTypeSelections(current => {
        let changed = false;
        const next: typeof current = {};
        for (const [url, mediaType] of Object.entries(current)) {
          if (updatedSourceUrls.has(url)) {
            changed = true;
          } else {
            next[url] = mediaType;
          }
        }
        return changed ? next : current;
      });
    }
    const nextUrls = appendRequestUrlsAfterVersion(
      urlsRef.current,
      pendingAddRequestContexts,
      observedVersion
    );
    const nextUrlSet = new Set(tokenizeAddInputUrls(nextUrls).map(normalizeComparableUrl));
    if (!headersManuallyEditedRef.current && updatedSourceUrls.size === 1) {
      const [updatedUrl] = [...updatedSourceUrls];
      const updatedContext = pendingAddRequestContexts[updatedUrl];
      if (
        updatedContext
        && nextUrlSet.has(normalizeComparableUrl(updatedUrl))
        && (typeof updatedContext.headers === 'string' || updatedContext.referer)
      ) {
        setHeaders(extensionHeaders(updatedContext, updatedContext.media === true));
      }
    }
    setUrls(current => appendRequestUrlsAfterVersion(
      current,
      pendingAddRequestContexts,
      observedVersion
    ));
  }, [isAddModalOpen, pendingAddRequestContexts, pendingAddRequestVersion]);

  useEffect(() => {
    if (!isQueueMenuOpen) return;
    const closeMenu = (event: PointerEvent) => {
      if (!actionMenuRef.current?.contains(event.target as Node)) {
        setIsQueueMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', closeMenu);
    return () => window.removeEventListener('pointerdown', closeMenu);
  }, [isQueueMenuOpen]);

  useEffect(() => {
    if (!isAddModalOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopmostModal(modalRef.current)) return;
      if (showKeychainModal) return;
      event.preventDefault();
      if (showingDuplicates) {
        setShowingDuplicates(false);
        flushQueuedExtensionHandoffs();
      } else if (isQueueMenuOpen) {
        setIsQueueMenuOpen(false);
      } else {
        closeModalFromDismissAction();
      }
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [closeModalFromDismissAction, flushQueuedExtensionHandoffs, isAddModalOpen, isQueueMenuOpen, showKeychainModal, showingDuplicates]);

  useEffect(() => {
    const requestId = ++freeSpaceRequestRef.current;
    const location = selectedGroup?.destination ?? saveLocation;
    if (!isAddModalOpen || !location) return;

    invoke('get_free_space', { path: location })
      .then(space => {
        if (freeSpaceRequestRef.current === requestId) {
          setFreeSpace(space);
        }
      })
      .catch(() => {
        if (freeSpaceRequestRef.current === requestId) {
          setFreeSpace('Unknown');
        }
      });
  }, [saveLocation, selectedGroup?.destination, isAddModalOpen]);

  useEffect(() => {
    const activeUrls = new Set(
      tokenizeAddInputUrls(urls).map(normalizeComparableUrl)
    );
    for (const sourceUrl of latestPlaylistRequestRef.current.keys()) {
      if (!activeUrls.has(sourceUrl)) {
        latestPlaylistRequestRef.current.delete(sourceUrl);
      }
    }
    for (const sourceUrl of playlistMediaSelectionsRef.current.keys()) {
      if (!activeUrls.has(sourceUrl)) {
        playlistMediaSelectionsRef.current.delete(sourceUrl);
      }
    }
    setPlaylistMediaTypeSelections(current => {
      const retained = Object.fromEntries(
        Object.entries(current).filter(([sourceUrl]) => activeUrls.has(sourceUrl))
      );
      return Object.keys(retained).length === Object.keys(current).length ? current : retained;
    });
    setPlaylistExpansions(current => {
      const retained = Object.fromEntries(
        Object.entries(current).filter(([sourceUrl]) => activeUrls.has(sourceUrl))
      );
      return Object.keys(retained).length === Object.keys(current).length ? current : retained;
    });

    const forcedMediaUrls = new Set(pendingAddMediaUrls.map(normalizeComparableUrl));
    const forcedTorrentUrls = new Set(pendingAddTorrentUrls.map(normalizeComparableUrl));
    const requestFilenames = Object.fromEntries(
      Object.entries(pendingAddRequestContexts)
        .filter(([, context]) => Boolean(context.filename))
        .map(([url, context]) => [url, context.filename])
    );
    const requestContextVersions = Object.fromEntries(
      Object.entries(pendingAddRequestContexts)
        .map(([url, context]) => [url, context.version])
    );
    const requestTorrentPaths = Object.fromEntries(
      Object.entries(pendingAddRequestContexts)
        .filter(([, context]) => Boolean(context.torrentPath))
        .map(([url, context]) => [url, context.torrentPath as string])
    );
    const requestTorrentCacheIds = Object.fromEntries(
      Object.entries(pendingAddRequestContexts)
        .filter(([, context]) => Boolean(context.torrentCacheId))
        .map(([url, context]) => [url, context.torrentCacheId as string])
    );
    setParsedItems(current => {
      const mediaModesBySourceUrl = buildMediaModesBySourceUrl(current, pendingAddRequestContexts);
      const selectedBySourceUrl = buildSelectedBySourceUrl(current, pendingAddRequestContexts);
      return reconcileDownloadRows(
        urls,
        current,
        hasExtensionRequestContext ? undefined : pendingAddFilename || undefined,
        forcedMediaUrls,
        undefined,
        requestFilenames,
        requestContextVersions,
        playlistExpansions,
        selectedBySourceUrl,
        forcedTorrentUrls,
        requestTorrentPaths,
        requestTorrentCacheIds,
        mediaModesBySourceUrl
      );
    });
  }, [
    urls,
    pendingAddFilename,
    pendingAddMediaUrls,
    pendingAddTorrentUrls,
    pendingAddRequestContexts,
    hasExtensionRequestContext,
    playlistExpansions
  ]);

  useEffect(() => {
    if (!isAddModalOpen) return;
    const maxConcurrentMetadataRequests = 4;
    // Magnet inspection is optional enrichment. Keep it in a separate lane
    // so a stalled public magnet cannot consume all slots needed to validate
    // required HTTP, media, or .torrent metadata in the same Add window.
    const maxConcurrentMagnetMetadataRequests = 2;
    const currentRowRequestKeys = new Set(
      parsedItems.map(row => `${row.id}:${row.generation}`)
    );
    const activeStandardRequests = () => {
      let count = 0;
      for (const key of metadataRequestsRef.current) {
        if (currentRowRequestKeys.has(key)) count += 1;
      }
      for (const key of playlistRequestsRef.current) {
        if (currentRowRequestKeys.has(key)) count += 1;
      }
      return count;
    };
    const activeMagnetRequests = () => {
      let count = 0;
      for (const key of magnetMetadataRequestsRef.current) {
        if (currentRowRequestKeys.has(key)) count += 1;
      }
      return count;
    };
    for (const row of parsedItems) {
      const isDirectMagnetEnrichment = row.isTorrent === true
        && isMagnetUrl(row.sourceUrl)
        && !row.torrentPath
        && row.torrentMetadataStatus !== 'ready'
        && row.torrentMetadataStatus !== 'error';
      if ((row.status !== 'loading' && !isDirectMagnetEnrichment) || row.selected === false) continue;
      if (row.isPlaylist && playlistExpansions[row.sourceUrl]) continue;
      const requestKey = `${row.id}:${row.generation}`;
      const requestSet = isDirectMagnetEnrichment
        ? magnetMetadataRequestsRef.current
        : row.isPlaylist ? playlistRequestsRef.current : metadataRequestsRef.current;
      if (requestSet.has(requestKey)) continue;
      if (isDirectMagnetEnrichment) {
        if (activeMagnetRequests() >= maxConcurrentMagnetMetadataRequests) continue;
      } else if (activeStandardRequests() >= maxConcurrentMetadataRequests) {
        continue;
      }
      requestSet.add(requestKey);
      if (row.isPlaylist) {
        // Invalidate stale playlist requests before any asynchronous settings,
        // keychain, or network work can yield. Otherwise an old request can
        // become the latest request again after the URL or browser context
        // has already changed.
        latestPlaylistRequestRef.current.set(row.sourceUrl, requestKey);
      }

      void (async () => {
        let shouldWakeMetadataScheduler = true;
        try {
          const settingsStore = useSettingsStore.getState();
          const login = getSiteLogin(row.sourceUrl, settingsStore);
          const contextUrl = requestContextUrlForRow(row);
          if (row.isTorrent) {
            const torrentCacheId = row.torrentCacheId || `${row.id}-${row.generation}`;
            const proxy = await getProxyArgs(settingsStore, row.sourceUrl);
            const torrentData = await invoke('inspect_torrent', {
              source: row.sourceUrl,
              id: torrentCacheId,
              cache: true,
              proxy: proxy ?? undefined,
              headers: isMagnetUrl(row.sourceUrl)
                ? undefined
                : (headersForRow(row.sourceUrl, false, undefined, contextUrl) || undefined),
              cookies: isMagnetUrl(row.sourceUrl)
                ? undefined
                : (cookiesForRow(row.sourceUrl, row.sourceUrl, false, undefined, contextUrl) || undefined),
              cookieScopes: isMagnetUrl(row.sourceUrl)
                ? undefined
                : cookieScopesForRow(row.sourceUrl, false, undefined, contextUrl),
              torrent: true
            });
            const isCurrentTorrentDraft = addModalOpenRef.current
              && parsedItemsRef.current.some(currentRow =>
                currentRow.id === row.id
                && currentRow.sourceUrl === row.sourceUrl
                && currentRow.generation === row.generation
                && (currentRow.torrentCacheId || `${currentRow.id}-${currentRow.generation}`) === torrentCacheId
              );
            if (!isCurrentTorrentDraft) {
              cachedTorrentDraftIdsRef.current.delete(torrentCacheId);
              if (torrentData.torrentPath) {
                void invoke('remove_torrent_metadata', { id: torrentCacheId }).catch(error => {
                  console.warn('Failed to remove stale torrent metadata:', error);
                });
              }
              return;
            }
            if (torrentData.torrentPath) {
              cachedTorrentDraftIdsRef.current.add(torrentCacheId);
            } else {
              cachedTorrentDraftIdsRef.current.delete(torrentCacheId);
            }
            const totalBytes = torrentData.totalBytes || undefined;
            shouldWakeMetadataScheduler = false;
            setParsedItems(current => updateRowIfCurrent(
              current,
              row.id,
              row.sourceUrl,
              row.generation,
              currentRow => ({
                ...currentRow,
                downloadUrl: !row.sourceUrl.trim().toLowerCase().startsWith('magnet:')
                  ? 'torrent:' + torrentData.infoHash
                  : row.sourceUrl,
                size: totalBytes ? formatBytes(totalBytes) : undefined,
                sizeBytes: totalBytes,
                status: 'ready',
                isTorrent: true,
                torrentMetadataStatus: isMagnetUrl(row.sourceUrl) ? 'ready' : currentRow.torrentMetadataStatus,
                torrentPath: torrentData.torrentPath,
                torrentCacheId,
                torrentInfoHash: torrentData.infoHash,
                torrentFiles: torrentData.files,
                file: canonicalizeDownloadFileName(torrentData.name?.trim() || currentRow.file),
                selectedTorrentFileIndices: currentRow.selectedTorrentFileIndices
                  ? (() => {
                      const available = new Set(torrentData.files.map(file => file.index));
                      return currentRow.selectedTorrentFileIndices.filter(index => available.has(index));
                    })()
                  : undefined
              })
            ));
            return;
          }
          const proxy = await getProxyArgs(settingsStore, row.sourceUrl);
          if (login && !useAuth && !keychainAccessReady && !keychainPromptDismissed) {
            shouldWakeMetadataScheduler = false;
            settingsStore.setShowKeychainModal(true);
            return;
          }
          if (row.isMedia) {
            const { mediaCookieSource } = settingsStore;
            const browserArg = mediaCookieSource !== 'none' ? mediaCookieSource : null;
            const browserProfile = browserArg
              ? settingsStore.mediaCookieBrowserProfiles?.[browserArg]?.trim() || null
              : null;
            let keychainPassword = null;
            if (login && !useAuth && keychainAccessReady) {
              try {
                keychainPassword = await invoke('get_keychain_password', { id: login.id });
              } catch (e) {
                console.warn("Could not fetch keychain password:", e);
              }
            }

            // The effective route, rather than only the original request
            // context, owns the media credential boundary. An opaque URL can
            // become media after the user selects Treat as media, so metadata
            // probing must suppress ordinary browser cookies just like the
            // final enqueue path does.
            const rowHeaders = headersForRow(row.sourceUrl, row.isMedia, row.mediaMode, contextUrl);
            const rowCookies = cookiesForRow(row.sourceUrl, row.sourceUrl, row.isMedia, row.mediaMode, contextUrl);
            const mediaMetadataArgs = {
              url: row.sourceUrl,
              cookieFile: settingsStore.mediaCookieFile?.trim() || null,
              cookieBrowser: browserArg,
              cookieBrowserProfile: browserProfile,
              userAgent: settingsStore.customUserAgent.trim() || null,
              username: useAuth
                ? username.trim() || null
                : typeof keychainPassword === 'string' && keychainPassword.trim()
                  ? login?.username || null
                  : null,
              password: useAuth ? password || null : keychainPassword,
              headers: rowHeaders || null,
              cookies: rowCookies || null,
              proxy
            };

            if (row.isPlaylist) {
              if (playlistExpansions[row.sourceUrl]) {
                shouldWakeMetadataScheduler = false;
                return;
              }
              const playlistData = await fetchMediaPlaylistMetadataDeduped({
                ...mediaMetadataArgs,
                url: contextUrl
              });
              if (latestPlaylistRequestRef.current.get(row.sourceUrl) !== requestKey) return;
              if (!playlistData.entries.length) {
                throw new Error(t($ => $.addDownloads.playlistNoEntries));
              }
              shouldWakeMetadataScheduler = false;
              setPlaylistExpansions(current => ({
                ...current,
                [row.sourceUrl]: playlistData
              }));
              return;
            }

            const mediaData = await fetchMediaMetadataDeduped(mediaMetadataArgs);
            if (mediaData && mediaData.formats.length > 0) {
              const mappedFormats = mediaData.formats.map(f => {
                const quality = f.resolution || 'Video';
                const container = f.ext.toUpperCase();
                const exactBytes = f.filesize || 0;
                const approxBytes = f.filesize_approx || 0;
                const bytes = exactBytes || approxBytes;
                const isApproximate = !exactBytes && approxBytes > 0;
                return {
                  name: `${quality} ${container}`,
                  quality,
                  ext: f.ext,
                  bytes,
                  isApproximate,
                  formatLabel: f.format_label || f.ext.toUpperCase(),
                  detail: bytes ? `${isApproximate ? '~' : ''}${formatBytes(bytes)}` : t($ => $.addDownloads.unknownSize),
                  selector: f.format_id,
                  type: quality.toLowerCase().includes('audio') ? 'Audio' : 'Video'
                };
              });
              const requestedSelection = row.playlistSourceUrl
                ? playlistMediaSelectionsRef.current.get(row.playlistSourceUrl)
                : undefined;
              const requestedFormatIndex = requestedSelection
                ? mappedFormats.findIndex(format =>
                    mediaTypeForFormat(format) === requestedSelection.mediaType
                    && mediaFormatForFormat(format) === requestedSelection.format
                    && mediaQualityForFormat(format) === requestedSelection.quality
                  )
                : -1;
              const fallbackFormatIndex = requestedSelection
                ? mappedFormats.findIndex(format =>
                    mediaTypeForFormat(format) === requestedSelection.mediaType
                    && mediaQualityForFormat(format) === requestedSelection.quality
                  )
                : -1;
              const defaultFormatIndex = selectPreferredMediaFormatIndex(
                mappedFormats,
                settingsStore.mediaDefaults
              );
              const selectedFormatIndex = requestedFormatIndex >= 0
                ? requestedFormatIndex
                : fallbackFormatIndex >= 0 ? fallbackFormatIndex : defaultFormatIndex;
              const selectedFormat = mappedFormats[selectedFormatIndex];
              shouldWakeMetadataScheduler = false;
              setParsedItems(current => updateRowIfCurrent(
                current,
                row.id,
                row.sourceUrl,
                row.generation,
                currentRow => ({
                  ...currentRow,
                  downloadUrl: row.sourceUrl,
                  file: canonicalizeDownloadFileName(
                    `${playlistFilePrefix(row.playlistIndex, row.playlistCount)}${mediaData.title}.${selectedFormat.ext}`
                  ),
                  size: selectedFormat.bytes ? selectedFormat.detail : undefined,
                  sizeBytes: selectedFormat.bytes || undefined,
                  status: 'ready',
                  formats: mappedFormats,
                  selectedFormat: selectedFormatIndex,
                  mediaSubtitles: mediaData.subtitles ?? [],
                  mediaAudioTracks: mediaData.audio_tracks ?? [],
                  mediaRawTracks: mediaData.raw_tracks ?? [],
                  mediaDashPeriods: mediaData.dash_periods ?? [],
                  mediaIsLive: mediaData.is_live === true,
                  mediaLiveStatus: mediaData.live_status,
                  mediaHasEncryptedFormats: mediaData.has_encrypted_formats === true,
                  mediaStreamProtocol: mediaData.stream_protocol,
                  mediaOptions: currentRow.mediaOptions ?? mediaOptionsFromDefaults(settingsStore.mediaDefaults, {
                    isLive: mediaData.is_live === true,
                    liveStatus: mediaData.live_status,
                  }),
                  playlistError: undefined,
                  mediaFormatFallback: undefined
                })
              ));
            } else {
              throw new Error(t($ => $.addDownloads.invalidMediaMetadata));
            }
          } else {
            let keychainPassword = null;
            if (login && !useAuth && keychainAccessReady) {
              try {
                keychainPassword = await invoke('get_keychain_password', { id: login.id });
              } catch (e) {
                console.warn("Could not fetch keychain password:", e);
              }
            }
            const meta = await invoke('fetch_metadata', {
              url: row.sourceUrl,
              userAgent: settingsStore.customUserAgent.trim() || null,
              username: useAuth
                ? username.trim() || null
                : typeof keychainPassword === 'string' && keychainPassword.trim()
                  ? login?.username || null
                  : null,
              password: useAuth ? password || null : keychainPassword,
              headers: headersForRow(row.sourceUrl, row.isMedia, row.mediaMode, contextUrl) || null,
              cookies: cookiesForRow(row.sourceUrl, row.sourceUrl, row.isMedia, row.mediaMode, contextUrl) || null,
              cookieScopes: cookieScopesForRow(row.sourceUrl, row.isMedia, row.mediaMode, contextUrl) || null,
              proxy,
              deferCookies: shouldDeferCookiesForRow(row.sourceUrl, contextUrl)
            });
            // Persist the stable source URL, not the resolved redirect. A
            // redirect target may be a short-lived signed URL (for example,
            // GitHub release assets) and would make later resumes fail after
            // its expiry. The metadata response remains useful for filename,
            // size, and resumability.
            const nextDownloadUrl = durableDownloadUrl(row.sourceUrl);
            shouldWakeMetadataScheduler = false;
            setParsedItems(current => updateRowIfCurrent(
              current,
              row.id,
              row.sourceUrl,
              row.generation,
              currentRow => ({
                ...currentRow,
                downloadUrl: nextDownloadUrl || currentRow.downloadUrl,
                file: canonicalizeDownloadFileName(
                  requestContextForUrl(contextUrl)?.filename
                    || (current.length === 1 ? suggestedFilenameForRow(contextUrl) : undefined)
                    || meta.filename
                ),
                size: meta.size_bytes ? meta.size : undefined,
                sizeBytes: meta.size_bytes || undefined,
                status: 'ready',
                resumable: meta.resumable,
                metadataBlockedReason: undefined
              })
            ));
          }
        } catch (e) {
          console.error("Meta fetch failed", e);
          const errorMessage = e instanceof Error ? e.message : String(e);
          const metadataBlockedReason = errorMessage.trim().toLowerCase().startsWith('ssrf blocked:')
            ? 'unsafe-url' as const
            : row.isMedia ? classifyMediaMetadataError(errorMessage) : undefined;
          shouldWakeMetadataScheduler = false;
          setParsedItems(current => updateRowIfCurrent(
            current,
            row.id,
            row.sourceUrl,
            row.generation,
            currentRow => ({
              ...currentRow,
              downloadUrl: currentRow.sourceUrl,
              size: undefined,
              sizeBytes: undefined,
              status: currentRow.isTorrent && isMagnetUrl(currentRow.sourceUrl)
                ? 'ready'
                : 'metadata-error',
              formats: undefined,
              selectedFormat: undefined,
              ...(currentRow.isTorrent
                ? {
                  torrentPath: undefined,
                  torrentCacheId: undefined,
                  torrentInfoHash: isMagnetUrl(currentRow.sourceUrl)
                    ? (currentRow.torrentInfoHash ?? extractMagnetInfoHash(currentRow.sourceUrl))
                    : undefined,
                  torrentFiles: undefined,
                  torrentMetadataStatus: isMagnetUrl(currentRow.sourceUrl) ? 'error' : undefined,
                  selectedTorrentFileIndices: undefined
                }
                : {}),
              metadataBlockedReason,
              playlistError: row.isPlaylist
                ? errorMessage
                : undefined
            })
          ));
        } finally {
          requestSet.delete(requestKey);
          if (shouldWakeMetadataScheduler) {
            setMetadataSchedulerRevision(revision => revision + 1);
          }
        }
      })();
    }
  }, [
    isAddModalOpen,
    keychainAccessReady,
    keychainPromptDismissed,
    metadataSchedulerRevision,
    parsedItems,
    pendingAddFilename,
    pendingAddMediaUrls,
    playlistExpansions,
    useAuth
  ]);

  useEffect(() => {
    if (!rememberLastUsedDownloadDirectory) {
      pendingLastUsedDownloadDirectoryRef.current = null;
    }
  }, [rememberLastUsedDownloadDirectory]);

  useEffect(() => {
    const requestId = ++locationResolutionRequestRef.current;
    if (parsedItems.length === 0) {
      setSelectedItemIndex(null);
      return;
    }
    setSelectedItemIndex(current =>
      current === null || current >= parsedItems.length ? 0 : current
    );
    if (isSaveLocationManual) return;
    if (parsedItems.length > 1) {
      const baseFolder = useSettingsStore.getState().baseDownloadFolder || '~/Downloads';
      void expandTilde(baseFolder).then(location => {
        if (requestId === locationResolutionRequestRef.current) {
          setSaveLocation(location);
        }
      });
      return;
    }
    const first = parsedItems[0];
    if (first.status !== 'ready' && first.status !== 'metadata-error') return;
    const currentSettings = useSettingsStore.getState();
    const effectiveFile = first.isMedia
      ? mediaFileNameForSelectedFormat(first.file, first)
      : canonicalizeDownloadFileName(first.file);
    void resolveCategoryDestination(
      currentSettings,
      categoryForFileName(effectiveFile, first.isTorrent === true, downloadCategories)
    ).then(location => {
      if (requestId === locationResolutionRequestRef.current) {
        setSaveLocation(location);
      }
    });
  }, [categorySubfoldersEnabled, downloadCategories, isSaveLocationManual, parsedItems]);

  useEffect(() => {
    if (
      !isAddModalOpen
      || parsedItems.length < 2
      || dedicatedFolderNameEditedRef.current
    ) {
      return;
    }
    setDedicatedFolderName(deriveBatchFolderName(
      pendingAddBatchName,
      pendingAddReferer,
      new Date(),
      parsedItems.map(item => item.file)
    ));
  }, [isAddModalOpen, parsedItems, pendingAddBatchName, pendingAddReferer]);

  useEffect(() => {
    if (groupChoice !== 'new' || !sanitizeBatchFolderName(groupName)) {
      setNewGroupDestination('');
      return;
    }
    let current = true;
    setNewGroupDestination('');
    void resolveSubfolderDestination(saveLocation, groupName).then(
      destination => { if (current) setNewGroupDestination(destination); },
      () => { if (current) setNewGroupDestination(''); }
    );
    return () => { current = false; };
  }, [groupChoice, groupName, saveLocation]);

  if (!isAddModalOpen) return null;

  const handleBrowse = async () => {
    try {
      const requestId = ++folderPickerRequestRef.current;
      const defaultPath = await expandTilde(saveLocation);
      const selected = await open({
        directory: true,
        multiple: false,
        defaultPath
    });
    if (requestId !== folderPickerRequestRef.current) return;
    if (selected && typeof selected === 'string') {
      ++locationResolutionRequestRef.current;
      const approvedPath = await useSettingsStore.getState().approveDownloadRoot(selected);
      if (requestId !== folderPickerRequestRef.current) return;
      setSaveLocation(approvedPath);
      setIsSaveLocationManual(true);
      const settings = useSettingsStore.getState();
      if (settings.rememberLastUsedDownloadDirectory) {
        pendingLastUsedDownloadDirectoryRef.current = approvedPath;
      }
    }
    } catch (e) {
      console.error("Failed to select folder:", e);
      addToast({
        message: e instanceof Error ? e.message : String(e),
        variant: 'error',
        isActionable: true
      });
    }
  };

  const categoryLocationForFile = (fileName: string, isTorrent = false) => {
    const currentSettings = useSettingsStore.getState();
    const category = categoryForFileName(fileName, isTorrent, currentSettings.downloadCategories);
    return resolveCategoryDestination(currentSettings, category);
  };

  const commitDedicatedFolderName = () => {
    const safeName = sanitizeBatchFolderName(dedicatedFolderName);
    if (!safeName) {
      addToast({
        message: t($ => $.addDownloads.dedicatedFolderNameRequired),
        variant: 'error',
        isActionable: true
      });
      return;
    }
    dedicatedFolderNameEditedRef.current = true;
    setDedicatedFolderName(safeName);
  };

  const destinationForFile = async (
    fileName: string,
    finalLocation: string,
    useSharedDestination: boolean,
    destinationOverride?: string,
    isTorrent = false,
    dedicatedFolderOverride?: Pick<SubmissionOptionsSnapshot, 'useDedicatedFolder' | 'dedicatedFolderName'>
  ): Promise<string> => {
    if (destinationOverride) return destinationOverride;
    const root = useSharedDestination
      ? finalLocation
      : await categoryLocationForFile(fileName, isTorrent);
    const useDedicatedFolder = dedicatedFolderOverride
      ? dedicatedFolderOverride.useDedicatedFolder
      : parsedItems.length > 1 && saveInDedicatedFolder;
    const folderName = dedicatedFolderOverride
      ? dedicatedFolderOverride.dedicatedFolderName
      : dedicatedFolderName;
    return useDedicatedFolder
      ? resolveSubfolderDestination(root, folderName)
      : root;
  };

  const revealTorrentAdvanced = (preferredIndex?: number) => {
    setAdvancedExpanded(true);
    setSelectedItemIndex(current => {
      const preferredIsSelectedTorrent = preferredIndex !== undefined
        && parsedItems[preferredIndex]?.selected !== false
        && parsedItems[preferredIndex]?.isTorrent;
      if (preferredIsSelectedTorrent) return preferredIndex;

      const currentIsSelectedTorrent = current !== null
        && parsedItems[current]?.selected !== false
        && parsedItems[current]?.isTorrent;
      if (currentIsSelectedTorrent) return current;

      const firstSelectedTorrentIndex = parsedItems.findIndex(item => item.selected !== false && item.isTorrent);
      return firstSelectedTorrentIndex >= 0 ? firstSelectedTorrentIndex : current;
    });
  };

  const handleAction = async (
    action: AddDownloadAction,
    options?: { skipTorrentRemoveConfirm?: boolean }
  ) => {
    if (isSubmitting || isSubmittingRef.current || !canSubmitMetadataRows(parsedItems) || mirrorsValidationError) {
      return;
    }
    if (speedLimitEnabled && (!Number.isFinite(Number(speedLimit)) || Number(speedLimit) <= 0)) {
      addToast({ message: t($ => $.addDownloads.speedInvalid), variant: 'error', isActionable: true });
      return;
    }
    const hasSelectedTorrent = parsedItems.some(item => item.selected !== false && item.isTorrent);
    if (hasSelectedTorrent && torrentSeedingEnabled && (!Number.isFinite(Number(torrentSeedTime)) || Number(torrentSeedTime) <= 0)) {
      addToast({ message: t($ => $.addDownloads.torrentSeedTimeInvalid), variant: 'error', isActionable: true });
      return;
    }
    if (hasSelectedTorrent && torrentSeedingEnabled && (!Number.isFinite(Number(torrentSeedRatio)) || Number(torrentSeedRatio) < 0)) {
      addToast({ message: t($ => $.addDownloads.torrentSeedRatioInvalid), variant: 'error', isActionable: true });
      return;
    }
    if (hasSelectedTorrent && torrentUploadLimitEnabled && (!Number.isFinite(Number(torrentUploadLimit)) || Number(torrentUploadLimit) <= 0)) {
      addToast({ message: t($ => $.addDownloads.torrentUploadLimitInvalid), variant: 'error', isActionable: true });
      return;
    }
    if (
      hasSelectedTorrent
      && torrentMaxPeers.trim()
      && (!Number.isInteger(Number(torrentMaxPeers)) || Number(torrentMaxPeers) < 0 || Number(torrentMaxPeers) > 1000)
    ) {
      revealTorrentAdvanced();
      addToast({ message: t($ => $.addDownloads.torrentMaxPeersInvalid), variant: 'error', isActionable: true });
      return;
    }
    if (hasSelectedTorrent && torrentPeerSpeedLimit.trim() && !normalizeSpeedLimitForBackend(torrentPeerSpeedLimit)) {
      revealTorrentAdvanced();
      addToast({ message: t($ => $.addDownloads.torrentPeerSpeedLimitInvalid), variant: 'error', isActionable: true });
      return;
    }
    if (hasSelectedTorrent && !isValidTorrentTrackerList(torrentTrackers)) {
      revealTorrentAdvanced();
      addToast({ message: t($ => $.addDownloads.torrentTrackersInvalid), variant: 'error', isActionable: true });
      return;
    }
    if (hasSelectedTorrent && !isValidTorrentExcludeTrackerList(torrentExcludeTrackers)) {
      revealTorrentAdvanced();
      addToast({ message: t($ => $.addDownloads.torrentExcludeTrackersInvalid), variant: 'error', isActionable: true });
      return;
    }
    if (hasSelectedTorrent && torrentTrackerConnectTimeout.trim() && !normalizeTorrentTrackerTimeout(torrentTrackerConnectTimeout)) {
      revealTorrentAdvanced();
      addToast({ message: t($ => $.addDownloads.torrentTrackerTimeoutInvalid), variant: 'error', isActionable: true });
      return;
    }
    if (hasSelectedTorrent && torrentTrackerTimeout.trim() && !normalizeTorrentTrackerTimeout(torrentTrackerTimeout)) {
      revealTorrentAdvanced();
      addToast({ message: t($ => $.addDownloads.torrentTrackerTimeoutInvalid), variant: 'error', isActionable: true });
      return;
    }
    if (hasSelectedTorrent && torrentTrackerInterval.trim() && normalizeTorrentTrackerInterval(torrentTrackerInterval) === undefined) {
      revealTorrentAdvanced();
      addToast({ message: t($ => $.addDownloads.torrentTrackerIntervalInvalid), variant: 'error', isActionable: true });
      return;
    }
    if (hasSelectedTorrent && (torrentPreviewHeadEnabled || torrentPreviewTailEnabled) && !torrentPreviewPriority) {
      revealTorrentAdvanced();
      addToast({ message: t($ => $.addDownloads.torrentPrioritizePieceInvalid), variant: 'error', isActionable: true });
      return;
    }
    for (const [itemIndex, item] of parsedItems.entries()) {
      if (item.selected === false || !item.isTorrent || !item.torrentFiles?.length) continue;
      const rows = item.torrentWebSeedRows ?? [];
      if (!normalizeTorrentWebSeedDrafts(rows, item.torrentFiles)) {
        revealTorrentAdvanced(itemIndex);
        addToast({ message: t($ => $.properties.torrentWebSeedsFailed), variant: 'error', isActionable: true });
        return;
      }
    }
    if (
      hasSelectedTorrent
      && torrentStopTimeout.trim()
      && (!Number.isInteger(Number(torrentStopTimeout)) || Number(torrentStopTimeout) < 0 || Number(torrentStopTimeout) > MAX_TORRENT_STOP_TIMEOUT)
    ) {
      revealTorrentAdvanced();
      addToast({ message: t($ => $.addDownloads.torrentStopTimeoutInvalid), variant: 'error', isActionable: true });
      return;
    }
    const removableTorrentFileCount = parsedItems.reduce((total, item) => {
      if (item.selected === false || !item.isTorrent || !item.torrentFiles?.length) return total;
      const selected = item.selectedTorrentFileIndices;
      if (!selected || selected.length === 0 || selected.length >= item.torrentFiles.length) return total;
      return total + item.torrentFiles.length - selected.length;
    }, 0);
    const beginValidatedSubmission = async () => {
      const releaseDownloadWork = beginDownloadWork();
      if (!releaseDownloadWork) return;
      try {
        await runValidatedAddAction(action);
      } finally {
        releaseDownloadWork();
      }
    };
    if (groupChoice === 'new' && !sanitizeBatchFolderName(groupName)) {
      addToast({ message: t($ => $.addDownloads.invalidDownloadGroupName), variant: 'error', isActionable: true });
      return;
    }
    if (!groupChoice && parsedItems.length > 1 && saveInDedicatedFolder && !sanitizeBatchFolderName(dedicatedFolderName)) {
      addToast({
        message: t($ => $.addDownloads.dedicatedFolderNameRequired),
        variant: 'error',
        isActionable: true
      });
      return;
    }
    if (!options?.skipTorrentRemoveConfirm && torrentRemoveUnselectedFile && removableTorrentFileCount > 0) {
      setPendingConfirmDialog({
        kind: 'torrent-remove-unselected',
        action,
        message: t($ => $.addDownloads.torrentRemoveUnselectedFileConfirm, {
          count: removableTorrentFileCount
        })
      });
      return;
    }
    await beginValidatedSubmission();
  };

  async function runValidatedAddAction(action: AddDownloadAction): Promise<void> {
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    const promptRequestId = ++folderPickerRequestRef.current;
    const promptRequestVersion = useDownloadStore.getState().pendingAddRequestVersion;
    const ownsPromptRequest = () => promptRequestId === folderPickerRequestRef.current;
    const isCurrentPromptRequest = () => {
      const currentStore = useDownloadStore.getState();
      return addModalOpenRef.current
        && currentStore.isAddModalOpen
        && ownsPromptRequest();
    };
    const finishPromptRequest = () => {
      // A stale prompt must not clear the busy state owned by a newer modal
      // submission. Modal closure performs its own cleanup in the effect above.
      if (!ownsPromptRequest()) return;
      pendingLastUsedDownloadDirectoryRef.current = null;
      isSubmittingRef.current = false;
      setIsSubmitting(false);
      flushQueuedExtensionHandoffs();
    };
    let finalLocation = saveLocation;
    let useSharedDestination = isSaveLocationManual;
    const destinationOverrides: Record<string | number, string> = {};
    const settings = useSettingsStore.getState();
    const platform = await getPlatformInfo().catch(() => ({ os: 'unknown' }));
    let submissionGroup: typeof pendingGroup;
    try {
      if (groupChoice === 'new') {
        const name = sanitizeBatchFolderName(groupName);
        submissionGroup = { name, destination: await resolveSubfolderDestination(finalLocation, name) };
      } else if (groupChoice) {
        if (!selectedGroup) throw new Error('Selected download group no longer exists');
        submissionGroup = await useDownloadStore.getState().resolveGroupForAdd(
          selectedGroup.id, selectedGroup.destination
        );
      }
      if (!isCurrentPromptRequest()) {
        finishPromptRequest();
        return;
      }
    } catch {
      if (isCurrentPromptRequest()) {
        addToast({ message: t($ => $.addDownloads.groupDestinationFailed), variant: 'error', isActionable: true });
      }
      finishPromptRequest();
      return;
    }
    if (!submissionGroup && settings.askWhereToSaveEachFile && parsedItems.length > 0) {
      try {
        const result = await runAddWindowFolderPrompt({
          items: parsedItems,
          saveLocation: finalLocation,
          isSaveLocationManual,
          isCurrentRequest: isCurrentPromptRequest,
          resolveCategoryPath: (fileName, isTorrent) => categoryLocationForFile(fileName, isTorrent),
          expandPath: expandTilde,
          openFolder: ({ title, defaultPath }) => open({
            directory: true,
            multiple: false,
            title,
            defaultPath
          })
        });
        if (result.status !== 'selected') {
          finishPromptRequest();
          return;
        }
        ++locationResolutionRequestRef.current;
        const approvedPath = await useSettingsStore.getState().approveDownloadRoot(result.path);
        if (!isCurrentPromptRequest()) {
          finishPromptRequest();
          return;
        }
        finalLocation = approvedPath;
        useSharedDestination = true;
        setSaveLocation(approvedPath);
        setIsSaveLocationManual(true);
        const currentSettings = useSettingsStore.getState();
        if (currentSettings.rememberLastUsedDownloadDirectory) {
          pendingLastUsedDownloadDirectoryRef.current = approvedPath;
        }
      } catch (e) {
        if (!isCurrentPromptRequest()) {
          finishPromptRequest();
          return;
        }
        console.error("Failed to select folder:", e);
        addToast({
          message: e instanceof Error ? e.message : String(e),
          variant: 'error',
          isActionable: true
        });
        finishPromptRequest();
        return;
      }
    }

    // Enter the short busy window only after any interactive OS folder picker
    // has completed so concurrent browser captures do not time out at 2s.
    // Re-read the live parsedItems ref after the picker resolves so metadata
    // that finished arriving while the dialog was open is never discarded.
    const latestParsedItems = parsedItemsRef.current;
    if (!canSubmitMetadataRows(latestParsedItems)) {
      finishPromptRequest();
      return;
    }
    setPendingAddModalBusy(true);
    setResolvedLocation(finalLocation);
    const validatedItemsSnapshot = latestParsedItems.map(item => ({ ...item }));
    const submissionOptions: SubmissionOptionsSnapshot = {
      useDedicatedFolder: validatedItemsSnapshot.length > 1 && saveInDedicatedFolder,
      dedicatedFolderName,
      mirrorTargetSourceUrl: mirrorTarget?.sourceUrl,
      normalizedMirrors
    };
    const newConflicts: DuplicateConflict[] = [];
    const plannedTargets: Array<{ location: string; fileName: string }> = [];
    const plannedInfoHashes = new Set<string>();
    const plannedUrls = new Set<string>();
    const reservedFilenameMatchIds = new Set<string>();

    try {
      const store = useDownloadStore.getState();
      for (let i = 0; i < validatedItemsSnapshot.length; i++) {
      const item = validatedItemsSnapshot[i];
      if (item.selected === false || item.isNzb === true) continue;
      let finalFile = item.isMedia
        ? mediaFileNameForSelectedFormat(item.file, item)
        : canonicalizeDownloadFileName(item.file);
      const itemLocation = submissionGroup?.destination ?? await destinationForFile(
        finalFile,
        finalLocation,
        useSharedDestination,
        destinationOverrides[i],
        item.isTorrent === true,
        submissionOptions
      );

      const itemInfoHash = item.isTorrent === true
        ? (item.torrentInfoHash?.trim().toLowerCase() || extractMagnetInfoHash(item.sourceUrl) || extractMagnetInfoHash(item.downloadUrl))
        : undefined;
      const normalizedDownloadUrl = normalizeComparableUrl(item.downloadUrl);
      const urlMatch = store.downloads.find(d => {
        if (d.status === 'failed') return false;
        // Completed torrents still own their torrent output and infoHash, so
        // surface them for explicit duplicate resolution (matching autoStart).
        if (itemInfoHash && d.isTorrent === true) {
          const existingHash = d.torrentInfoHash?.trim().toLowerCase() || extractMagnetInfoHash(d.url);
          if (existingHash && existingHash === itemInfoHash) return true;
        }
        if (d.status === 'completed') return false;
        if (normalizeComparableUrl(d.url) === normalizedDownloadUrl) return true;
        return false;
      });
      const hasBatchSwarmOrUrlConflict = Boolean(
        (itemInfoHash && plannedInfoHashes.has(itemInfoHash))
        || plannedUrls.has(normalizedDownloadUrl)
      );
      const hasBatchConflict = plannedTargets.some(target =>
        downloadLocationEquals(
          target.location,
          target.fileName,
          itemLocation,
          finalFile,
          platform.os
        )
      );
      if (urlMatch) {
        const urlMatchDestination = urlMatch.destination ||
          await resolveCategoryDestination(settings, urlMatch.category);
        const canReplaceUrlMatch = !isTransferLocked(urlMatch.status);
        const isDirectUncachedMagnet = item.isTorrent === true
          && isMagnetUrl(item.sourceUrl)
          && !item.torrentPath;
        newConflicts.push({
          id: item.id,
          fileName: finalFile,
          reason: { type: 'url', msg: t($ => $.addDownloads.urlAlreadyQueued) },
          resolution: isDirectUncachedMagnet
            ? (canReplaceUrlMatch ? 'replace' : 'skip')
            : 'rename',
          replaceAllowed: canReplaceUrlMatch,
          existingDownloadId: urlMatch.id,
          existingGeneration: currentDownloadLifecycleGeneration(urlMatch.id),
          existingDownloadUrl: urlMatch.url,
          existingDownloadFileName: urlMatch.fileName,
          existingDownloadDestination: urlMatchDestination,
          existingDownloadIsMedia: Boolean(urlMatch.isMedia)
        });
      } else if (hasBatchSwarmOrUrlConflict) {
        newConflicts.push({
          id: item.id,
          fileName: finalFile,
          reason: { type: 'url', msg: t($ => $.addDownloads.urlAlreadyQueued) },
          resolution: 'skip',
          replaceAllowed: false
        });
      } else if (hasBatchConflict) {
        newConflicts.push({
          id: item.id,
          fileName: finalFile,
          reason: { type: 'file', msg: t($ => $.addDownloads.destinationConflict) },
          resolution: 'rename',
          replaceAllowed: false
        });
      } else {
        const filenameCandidates: Array<{
          download: DownloadItem;
          sameDestination: boolean;
          destination: string;
        }> = [];
        for (const download of store.downloads) {
          if (
            download.status === 'completed'
            || !downloadMediaKindsMatch(download.isMedia, item.isMedia)
            || !downloadFileNamesMatch(download.fileName, finalFile)
          ) {
            continue;
          }
          const destination = download.destination ||
            await resolveCategoryDestination(settings, download.category);
          filenameCandidates.push({
            download,
            sameDestination: downloadLocationEquals(
              destination,
              download.fileName,
              itemLocation,
              finalFile,
              platform.os
            ),
            destination
          });
        }
        filenameCandidates.sort((left, right) =>
          Number(right.sameDestination) - Number(left.sameDestination)
          || Number(reservedFilenameMatchIds.has(left.download.id)) - Number(reservedFilenameMatchIds.has(right.download.id))
          || (right.download.downloadedBytes ?? 0) - (left.download.downloadedBytes ?? 0)
          || (right.download.fraction ?? 0) - (left.download.fraction ?? 0)
          || left.download.dateAdded.localeCompare(right.download.dateAdded)
        );
        const filenameMatchCandidate = filenameCandidates.find(candidate =>
          !reservedFilenameMatchIds.has(candidate.download.id)
        ) || filenameCandidates[0];
        const filenameMatch = filenameMatchCandidate?.download;

        if (filenameMatch) {
          const canReplace = !reservedFilenameMatchIds.has(filenameMatch.id)
            && !isUsenetReference(filenameMatch.url)
            && !isTransferLocked(filenameMatch.status);
          newConflicts.push({
            id: item.id,
            fileName: finalFile,
            reason: { type: 'file', msg: t($ => $.addDownloads.matchingDownloadFilename) },
            resolution: canReplace ? 'replace' : 'rename',
            replaceAllowed: canReplace,
            existingDownloadId: filenameMatch.id,
            existingGeneration: currentDownloadLifecycleGeneration(filenameMatch.id),
            existingDownloadUrl: filenameMatch.url,
            existingDownloadFileName: filenameMatch.fileName,
            existingDownloadDestination: filenameMatchCandidate.destination,
            existingDownloadIsMedia: Boolean(filenameMatch.isMedia)
          });
          reservedFilenameMatchIds.add(filenameMatch.id);
          plannedTargets.push({ location: itemLocation, fileName: finalFile });
          plannedUrls.add(normalizedDownloadUrl);
          if (itemInfoHash) plannedInfoHashes.add(itemInfoHash);
          continue;
        }

        let existingDownload;
        let existingDownloadDestination: string | undefined;
        for (const download of store.downloads) {
          const destination = download.destination ||
            await resolveCategoryDestination(settings, download.category);
          if (
            downloadLocationEquals(
              destination,
              download.fileName,
              itemLocation,
              finalFile,
              platform.os
            )
          ) {
            existingDownload = download;
            existingDownloadDestination = destination;
            break;
          }
        }

        let diskTargetKind: string | null = null;
        let diskTargetFingerprint: string | undefined;
        let diskTargetOwner: string | undefined;
        try {
          const targetInfo = await invoke('inspect_download_target', {
            path: await resolveDownloadFilePath(itemLocation, finalFile)
          });
          diskTargetKind = targetInfo.kind;
          diskTargetFingerprint = targetInfo.fingerprint;
          diskTargetOwner = targetInfo.ownedBy;
        } catch (e) {
          console.error("Failed to check if file exists on disk:", e);
          throw e;
        }

        const fileExistsOnDisk = diskTargetKind !== null && diskTargetKind !== 'missing';
        const hasFirelinkOwnedTarget = Boolean(diskTargetOwner);
        const diskReplaceAllowed = !item.isTorrent && diskTargetKind === 'regularFile'
          && !diskTargetOwner
          && Boolean(diskTargetFingerprint);
        const canReplaceExistingDownload = existingDownload
          ? !isUsenetReference(existingDownload.url)
            && !isTransferLocked(existingDownload.status)
            && (!diskTargetOwner || diskTargetOwner === existingDownload.id)
          : false;
        if (existingDownload || fileExistsOnDisk || hasFirelinkOwnedTarget) {
          const isDirectUncachedMagnet = item.isTorrent === true
            && isMagnetUrl(item.sourceUrl)
            && !item.torrentPath;
          const replaceAllowed = existingDownload ? canReplaceExistingDownload : diskReplaceAllowed;
          newConflicts.push({
            id: item.id,
            fileName: finalFile,
            reason: {
              type: 'file',
              msg: existingDownload || hasFirelinkOwnedTarget
                ? t($ => $.addDownloads.existingDownloadDestination)
                : t($ => $.addDownloads.fileExistsOnDisk)
            },
            resolution: isDirectUncachedMagnet
              ? (replaceAllowed ? 'replace' : 'skip')
              : 'rename',
            replaceAllowed,
            ...(existingDownload ? {} : diskReplaceAllowed
              ? { replaceFingerprint: diskTargetFingerprint }
              : {}),
            ...(existingDownload ? {
              existingDownloadId: existingDownload.id,
              existingGeneration: currentDownloadLifecycleGeneration(existingDownload.id),
              existingDownloadUrl: existingDownload.url,
              existingDownloadFileName: existingDownload.fileName,
              existingDownloadDestination,
              existingDownloadIsMedia: Boolean(existingDownload.isMedia)
            } : {})
          });
        }
      }
      plannedTargets.push({ location: itemLocation, fileName: finalFile });
      plannedUrls.add(normalizedDownloadUrl);
      if (itemInfoHash) plannedInfoHashes.add(itemInfoHash);
      }
    } catch (error) {
      // Conflict review is part of the submission transaction. If destination
      // resolution or target inspection fails, release queued browser
      // handoffs and leave the draft reviewable instead of wedging the Add
      // window in a permanently busy state or silently skipping a conflict.
      console.error("Failed to review download conflicts:", error);
      addToast({
        message: t($ => $.addDownloads.destinationCheckFailed),
        variant: 'error',
        isActionable: true
      });
      flushQueuedExtensionHandoffs();
      isSubmittingRef.current = false;
      setIsSubmitting(false);
      return;
    }

    if (newConflicts.length > 0) {
      pendingDuplicateItemsRef.current = validatedItemsSnapshot;
      duplicateSnapshotVersionRef.current = promptRequestVersion;
      pendingDuplicateOptionsRef.current = submissionOptions;
      setConflicts(newConflicts);
      setPendingAction(action);
      setPendingUseSharedDestination(useSharedDestination);
      setPendingDestinationOverrides(destinationOverrides);
      setPendingGroup(submissionGroup);
      setShowingDuplicates(true);
      // Release busy state while waiting on the user's duplicate decision so
      // concurrent browser captures and Phase 2 media updates do not hit 2s
      // HTTP 504 timeouts; executeAddDownloads commits the snapshotted rows.
      flushQueuedExtensionHandoffs(false);
      isSubmittingRef.current = false;
      setIsSubmitting(false);
      return;
    }

    try {
      await executeAddDownloads(
        action,
        finalLocation,
        useSharedDestination,
        undefined,
        destinationOverrides,
        submissionGroup,
        validatedItemsSnapshot,
        promptRequestVersion,
        submissionOptions
      );
    } catch (error) {
      addToast({
        message: error instanceof Error ? error.message : String(error),
        variant: 'error',
        isActionable: true
      });
    } finally {
      flushQueuedExtensionHandoffs();
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  }

  const executeAddDownloads = async (
    action: AddDownloadAction,
    finalLocation: string,
    useSharedDestination: boolean,
    resolutions?: {
      id: string;
      resolution: 'rename' | 'replace' | 'skip';
      replaceFingerprint?: string;
    }[],
    destinationOverrides: Record<string | number, string> = {},
    submissionGroup?: typeof pendingGroup,
    itemsSnapshot?: AddDownloadDraftRow[],
    snapshotRequestVersion?: number | null,
    submissionOptions?: SubmissionOptionsSnapshot
  ) => {
      const sourceItems = itemsSnapshot ?? parsedItems;
      const effectiveSubmissionOptions: SubmissionOptionsSnapshot = submissionOptions ?? {
        useDedicatedFolder: sourceItems.length > 1 && saveInDedicatedFolder,
        dedicatedFolderName,
        mirrorTargetSourceUrl: mirrorTarget?.sourceUrl,
        normalizedMirrors
      };
      let itemsToAdd: Array<AddDownloadDraftRow | null> = sourceItems.map(item =>
        item.selected === false ? null : item
      );
      const platform = await getPlatformInfo().catch(() => ({ os: 'unknown' }));
      let updatedCount = 0;
      const replacements = new Map<number, { item: DownloadItem; generation: string }>();
      if (submissionGroup?.id) {
        await useDownloadStore.getState().resolveGroupForAdd(submissionGroup.id, submissionGroup.destination);
      }
      let groupCreation: Promise<DownloadGroup> | undefined;
      const ensureGroupId = async () => {
        if (!submissionGroup || submissionGroup.id) return submissionGroup?.id;
        groupCreation ??= useDownloadStore.getState().createGroup(
          submissionGroup.name, submissionGroup.destination
        );
        const group = await groupCreation;
        setGroupChoice(`group:${group.id}`);
        return group.id;
      };

      if (resolutions) {
         for (const res of resolutions) {
             const idx = itemsToAdd.findIndex((candidate, index) =>
               candidate !== null && (candidate.id === res.id || String(index) === res.id)
             );
             if (idx === -1) continue;
             const item = itemsToAdd[idx];
             if (!item) continue;
             const conflict = conflicts.find(c => c.id === res.id);
             const itemOverride = destinationOverrides[item.id] ?? destinationOverrides[idx];

             if (res.resolution === 'skip') {
                 itemsToAdd[idx] = null;
             } else if (res.resolution === 'rename') {
                 itemsToAdd[idx] = { ...item, replaceExistingFingerprint: undefined };
                 let finalFile = item.isMedia
                   ? mediaFileNameForSelectedFormat(item.file, item)
                   : canonicalizeDownloadFileName(item.file);
        const itemLocation = submissionGroup?.destination ?? await destinationForFile(
          finalFile,
          finalLocation,
          useSharedDestination,
          itemOverride,
          item.isTorrent === true,
          effectiveSubmissionOptions
        );
                 
                 let count = 1;
                 let newName = finalFile;
                 let exists = true;
                 let diskInspectionFailed = false;
                 const batchTargets: Array<{ location: string; fileName: string }> = [];
                 for (const [candidateIndex, candidate] of itemsToAdd.entries()) {
                   if (!candidate || candidateIndex === idx) continue;
                   const candidateFile = candidate.isMedia
                     ? mediaFileNameForSelectedFormat(candidate.file, candidate)
                     : canonicalizeDownloadFileName(candidate.file);
                   const candidateOverride = destinationOverrides[candidate.id] ?? destinationOverrides[candidateIndex];
                   const candidateLocation = submissionGroup?.destination ?? await destinationForFile(
                     candidateFile,
                     finalLocation,
                     useSharedDestination,
                     candidateOverride,
                     candidate.isTorrent === true,
                     effectiveSubmissionOptions
                   );
                   batchTargets.push({ location: candidateLocation, fileName: candidateFile });
                 }
                 
                 while (exists && count < 1000) {
          const currentSettings = useSettingsStore.getState();
          newName = downloadFileNameWithSuffix(
            finalFile,
            ` (${count})`,
            currentSettings.downloadCategories
          );
          let storeHas = false;
          for (const download of useDownloadStore.getState().downloads) {
            const destination = download.destination ||
              await resolveCategoryDestination(currentSettings, download.category);
            if (
              downloadLocationEquals(
                destination,
                download.fileName,
                itemLocation,
                newName,
                platform.os
              ) &&
              download.status !== 'failed'
            ) {
              storeHas = true;
              break;
            }
          }
                     let diskHas = false;
                     try {
                       const targetInfo = await invoke('inspect_download_target', {
                         path: await resolveDownloadFilePath(itemLocation, newName)
                       });
                       diskHas = targetInfo.kind !== 'missing';
                     } catch (error) {
                       console.error("Failed to check renamed download target:", error);
                       diskInspectionFailed = true;
                       break;
                     }
                     const batchHas = batchTargets.some(target => downloadLocationEquals(
                         target.location,
                         target.fileName,
                         itemLocation,
                         newName,
                         platform.os
                       ));
                     exists = storeHas || diskHas || batchHas;
                     count++;
                 }
                 if (diskInspectionFailed) {
                   throw new Error(t($ => $.addDownloads.destinationCheckFailed));
                 }
                 if (exists) {
                   throw new Error(t($ => $.addDownloads.noAvailableName, { file: finalFile }));
                 }
                 
                 itemsToAdd[idx] = { ...item, file: newName, replaceExistingFingerprint: undefined };
             } else if (res.resolution === 'replace') {
              if (!conflict?.replaceAllowed) {
                const finalFile = item.isMedia
                  ? mediaFileNameForSelectedFormat(item.file, item)
                  : canonicalizeDownloadFileName(item.file);
                throw new Error(t($ => $.addDownloads.cannotReplace, { file: finalFile }));
              }
              // A group persistence failure must never happen for the first
              // time after the existing completed file has been removed.
              const replacementGroupId = await ensureGroupId();
              const finalFile = item.isMedia
                ? mediaFileNameForSelectedFormat(item.file, item)
                : canonicalizeDownloadFileName(item.file);
        const itemLocation = submissionGroup?.destination ?? await destinationForFile(
          finalFile,
          finalLocation,
          useSharedDestination,
          itemOverride,
          item.isTorrent === true,
          effectiveSubmissionOptions
        );
        const store = useDownloadStore.getState();
        let existingItem: DownloadItem | undefined;
        let existingItemDestination: string | undefined;
        if (conflict?.existingDownloadId) {
          existingItem = store.downloads.find(download => download.id === conflict.existingDownloadId);
          if (!existingItem || conflict.existingGeneration !== currentDownloadLifecycleGeneration(existingItem.id)) {
            throw new Error(t($ => $.addDownloads.cannotReplace, { file: finalFile }));
          }

          const currentSettings = useSettingsStore.getState();
          const currentDestination = existingItem.destination ||
            await resolveCategoryDestination(currentSettings, existingItem.category);
          existingItemDestination = currentDestination;
          const identityMatches = typeof conflict.existingDownloadUrl === 'string'
            && typeof conflict.existingDownloadFileName === 'string'
            && typeof conflict.existingDownloadDestination === 'string'
            && conflict.existingDownloadIsMedia !== undefined
            && duplicateDownloadIdentityMatches(
              {
                url: existingItem.url,
                fileName: existingItem.fileName,
                destination: currentDestination,
                isMedia: Boolean(existingItem.isMedia)
              },
              {
                url: conflict.existingDownloadUrl,
                fileName: conflict.existingDownloadFileName,
                destination: conflict.existingDownloadDestination,
                isMedia: conflict.existingDownloadIsMedia
              },
              platform.os
            );
          if (!identityMatches) {
            throw new Error(t($ => $.addDownloads.cannotReplace, { file: finalFile }));
          }
        }

        if (existingItem && isTransferLocked(existingItem.status)) {
          throw new Error(t($ => $.addDownloads.pauseBeforeReplace, { file: existingItem.fileName }));
        }

        if (!existingItem) {
          let diskTargetKind: string | null = null;
          let diskTargetFingerprint: string | undefined;
          let diskTargetOwner: string | undefined;
          let diskTargetInspectionFailed = false;
          try {
            const targetInfo = await invoke('inspect_download_target', {
              path: await resolveDownloadFilePath(itemLocation, finalFile)
            });
            diskTargetKind = targetInfo.kind;
            diskTargetFingerprint = targetInfo.fingerprint;
            diskTargetOwner = targetInfo.ownedBy;
          } catch (e) {
            console.error("Failed to check if file exists on disk:", e);
            diskTargetInspectionFailed = true;
          }

          if (diskTargetInspectionFailed) {
            throw new Error(t($ => $.addDownloads.destinationCheckFailed));
          }

          if (diskTargetKind === 'regularFile' && diskTargetFingerprint && !diskTargetOwner) {
            if (!unmanagedReplacementFingerprintMatches(
              diskTargetKind,
              diskTargetFingerprint,
              diskTargetOwner,
              res.replaceFingerprint
            )) {
              throw new Error(t($ => $.addDownloads.cannotReplace, { file: finalFile }));
            }
            itemsToAdd[idx] = {
              ...item,
              replaceExistingFingerprint: diskTargetFingerprint
            };
            continue;
          }

          if (diskTargetKind === 'missing') {
            itemsToAdd[idx] = {
              ...item,
              replaceExistingFingerprint: undefined
            };
            continue;
          }

          throw new Error(t($ => $.addDownloads.cannotReplace, { file: finalFile }));
        }
        const incomingMediaFormat = mediaFormatSelectorForRow(item);
        const incomingMediaOptions = item.isMedia && item.mediaOptions
          ? ((item.formats?.[item.selectedFormat ?? 0]?.type === 'Audio') && item.mediaOptions.subtitleMode === 'embed'
              ? { ...item.mediaOptions, subtitleMode: 'sidecar' as const }
              : item.mediaOptions)
          : undefined;
        const mediaFormatChanged = item.isMedia
          && (existingItem.mediaFormatSelector !== incomingMediaFormat
            || JSON.stringify(existingItem.mediaOptions ?? null) !== JSON.stringify(incomingMediaOptions ?? null));
        const mediaRouteChanged = Boolean(existingItem.isMedia) !== Boolean(item.isMedia);
        const torrentReplacement = Boolean(item.isTorrent) || Boolean(existingItem.isTorrent);
        const destinationChanged = existingItemDestination !== undefined
          && !downloadLocationEquals(
            existingItemDestination,
            existingItem.fileName,
            itemLocation,
            finalFile,
            platform.os
          );
        if (existingItem.status === 'completed' || mediaFormatChanged || mediaRouteChanged || torrentReplacement || destinationChanged) {
          // Completed replacements must remove the old file so the
          // new transfer cannot be treated as an already-complete
          // aria2 target. A media-route or format replacement must also
          // remove the old output: partial yt-dlp and Aria2 payloads are
          // different transfer contracts and cannot safely share progress.
          // A torrent replacement needs a fresh identity because its cached
          // metadata is keyed by the new row ID and its output contract
          // differs from a normal file transfer. Unfinished ordinary rows
          // use the in-place path to preserve their resumable assets and
          // progress.
          if (!conflict.existingGeneration) throw new Error(t($ => $.addDownloads.cannotReplace, { file: finalFile }));
          replacements.set(idx, { item: existingItem, generation: conflict.existingGeneration });
         } else {
           const contextUrl = requestContextUrlForRow(item);
           const replaced = await store.replaceDownload(existingItem.id, {
             url: item.downloadUrl,
             username: useAuth ? username.trim() : undefined,
             password: useAuth ? password.trim() : undefined,
             headers: headersForRow(item.sourceUrl, item.isMedia, item.mediaMode, contextUrl) || undefined,
             cookies: cookiesForRow(item.sourceUrl, item.downloadUrl, item.isMedia, item.mediaMode, contextUrl) || undefined,
             mirrors: item.sourceUrl === effectiveSubmissionOptions.mirrorTargetSourceUrl ? effectiveSubmissionOptions.normalizedMirrors : undefined,
             connections: item.isTorrent ? undefined : Number(connections),
             speedLimit: speedLimitEnabled ? `${speedLimit}K` : undefined,
             checksum: checksumEnabled && checksumValue.trim()
               ? `${checksumAlgo}=${checksumValue.trim()}`
               : undefined,
             sftpHostKeyMd: !item.isTorrent && item.sourceUrl.trim().toLowerCase().startsWith('sftp:')
               ? sftpHostKeyMd.trim() || undefined
               : undefined,
             lastError: undefined
           }, pendingAction);
           if (!replaced) {
             const rejected = useDownloadStore.getState().downloads.find(download => download.id === existingItem.id);
             throw new Error(rejected?.lastError || t($ => $.addDownloads.backendRejectedStart));
           }
           if (replacementGroupId) await store.assignToGroup([existingItem.id], replacementGroupId);

           // The existing row was updated in place; do not create a
           // second identity for the same filename.
           itemsToAdd[idx] = null;
            updatedCount += 1;
            continue;
          }
        }
      }
    }

      let addedCount = 0;
      let remoteNzbCount = 0;
      let lastRemoteNzbId: string | null = null;
      const failures: string[] = [];
      const failedSourceUrls = new Set<string>();

      let resolvedUsenetEnabled = usenetEnabled;
      let resolvedRemoteUsenetServer = remoteUsenetServer;
      if (itemsToAdd.some(item => item?.isNzb === true)) {
        try {
          const freshUsenet = await invoke('get_usenet_settings');
          resolvedUsenetEnabled = freshUsenet.enabled;
          resolvedRemoteUsenetServer = freshUsenet.remoteServer
            ? { server: freshUsenet.remoteServer, username: freshUsenet.remoteUsername ?? '' }
            : null;
          setUsenetEnabled(resolvedUsenetEnabled);
          setRemoteUsenetServer(resolvedRemoteUsenetServer);
        } catch {
          // Fall back to the previously hydrated Usenet state if lookup fails.
        }
      }

      for (const [itemIndex, item] of itemsToAdd.entries()) {
        if (!item) continue;
        if (item.isNzb === true) {
          let importedId: string | null = null;
          try {
            const nzbPath = normalizeLocalNzbPath(item.sourceUrl);
            if (!resolvedUsenetEnabled && resolvedRemoteUsenetServer) {
              // Remote NZBGet RPC can span seconds; release pendingAddModalBusy
              // around the network call so concurrent browser captures do not time out.
              setPendingAddModalBusy(false);
              let remoteId: string;
              try {
                remoteId = await invoke('external_nzbget', {
                  server: resolvedRemoteUsenetServer.server,
                  username: resolvedRemoteUsenetServer.username,
                  path: nzbPath,
                });
              } finally {
                setPendingAddModalBusy(true);
              }
              remoteNzbCount += 1;
              lastRemoteNzbId = remoteId;
              addedCount += 1;
              continue;
            }
            if (!resolvedUsenetEnabled) {
              throw new Error(t($ => $.settings.usenet.description));
            }
            const imported = await invoke('import_nzb', { path: nzbPath });
            importedId = imported.id;
            const nzbFileName = canonicalizeDownloadFileName(item.file.trim()) || imported.fileName;
            const itemOverride = destinationOverrides[item.id] ?? destinationOverrides[itemIndex];
            const nzbDestination = submissionGroup?.destination ?? (useSharedDestination || effectiveSubmissionOptions.useDedicatedFolder || itemOverride
              ? await destinationForFile(
                  nzbFileName,
                  finalLocation,
                  useSharedDestination,
                  itemOverride,
                  false,
                  effectiveSubmissionOptions
                )
              : undefined);
            const accepted = await addDownload({
              ...imported,
              fileName: nzbFileName,
              groupId: await ensureGroupId(),
              category: categoryForFileName(
                nzbFileName,
                false,
                useSettingsStore.getState().downloadCategories
              ),
              destination: nzbDestination,
              dateAdded: new Date().toISOString(),
              resumable: true,
            }, action);
            if (!accepted) {
              const rejected = useDownloadStore.getState().downloads.find(download => download.id === imported.id);
              throw new Error(rejected?.lastError || t($ => $.addDownloads.backendRejectedStart));
            }
            addedCount += 1;
          } catch (e) {
            if (importedId && !useDownloadStore.getState().downloads.some(row => row.id === importedId)) {
              await invoke('remove_download', { id: importedId, deleteAssets: true }).catch(() => undefined);
            }
            console.error("Failed to add NZB:", e);
            failedSourceUrls.add(normalizeComparableUrl(item.sourceUrl));
            failures.push(`${item.file}: ${e instanceof Error ? e.message : String(e)}`);
          }
          continue;
        }
        let allocatedId: string | null = null;
        try {
          const id = crypto.randomUUID();
          allocatedId = id;
          const contextUrl = requestContextUrlForRow(item);
          let torrentPath = item.torrentPath;
          if (item.isTorrent) {
            if (item.torrentPath) {
              torrentPath = await invoke('copy_torrent_metadata', {
                sourceId: item.torrentCacheId || item.id,
                targetId: id,
                expectedInfoHash: item.torrentInfoHash
              });
              // The preview owns its copy until dismissal, including after a failed submission.
            } else if (!isMagnetUrl(item.sourceUrl)) {
              // Keep a safe fallback for rows restored from an older draft
              // shape that did not retain the preview cache identity.
              const proxy = await getProxyArgs(useSettingsStore.getState(), item.sourceUrl);
              const torrentData = await invoke('inspect_torrent', {
                source: item.sourceUrl,
                id,
                cache: true,
                proxy: proxy ?? undefined,
                headers: headersForRow(item.sourceUrl, item.isMedia, undefined, contextUrl) || undefined,
                cookies: cookiesForRow(item.sourceUrl, item.sourceUrl, item.isMedia, undefined, contextUrl) || undefined,
                cookieScopes: cookieScopesForRow(item.sourceUrl, item.isMedia, undefined, contextUrl),
                torrent: true
              });
              torrentPath = torrentData.torrentPath;
            }
          }
          let finalFile = item.isMedia
            ? mediaFileNameForSelectedFormat(item.file, item)
            : canonicalizeDownloadFileName(item.file);
          let formatSelector = mediaFormatSelectorForRow(item);
        const category = categoryForFileName(
          finalFile,
          item.isTorrent === true,
          useSettingsStore.getState().downloadCategories
        );
        const itemOverride = destinationOverrides[item.id] ?? destinationOverrides[itemIndex];
        const replacement = replacements.get(itemIndex);
        const draft: DownloadDraft = {
          id,
          groupId: await ensureGroupId() ?? replacement?.item.groupId,
          url: item.downloadUrl,
          fileName: finalFile,
          category,
          dateAdded: new Date().toISOString(),
          // HTTP connections and yt-dlp fragment concurrency are separate
          // from BitTorrent peer limits. Torrent rows use bt-max-peers below
          // and must not inherit the generic 1–16 HTTP setting.
          connections: item.isTorrent ? undefined : Number(connections),
          speedLimit: speedLimitEnabled ? `${speedLimit}K` : undefined,
          username: item.isTorrent ? undefined : useAuth ? username.trim() : undefined,
          password: item.isTorrent ? undefined : useAuth ? password.trim() : undefined,
          sftpHostKeyMd: !item.isTorrent && item.sourceUrl.trim().toLowerCase().startsWith('sftp:')
            ? sftpHostKeyMd.trim() || undefined
            : undefined,
          headers: item.isTorrent ? undefined : headersForRow(item.sourceUrl, item.isMedia, item.mediaMode, contextUrl) || undefined,
          checksum: checksumEnabled && checksumValue.trim()
            ? `${checksumAlgo}=${checksumValue.trim()}`
            : undefined,
          cookies: item.isTorrent ? undefined : cookiesForRow(item.sourceUrl, item.downloadUrl, item.isMedia, item.mediaMode, contextUrl) || undefined,
          mirrors: item.sourceUrl === effectiveSubmissionOptions.mirrorTargetSourceUrl ? effectiveSubmissionOptions.normalizedMirrors : undefined,
          destination: submissionGroup?.destination ?? (useSharedDestination || effectiveSubmissionOptions.useDedicatedFolder || itemOverride
            ? await destinationForFile(
                finalFile,
                finalLocation,
                useSharedDestination,
                itemOverride,
                item.isTorrent === true,
                effectiveSubmissionOptions
              )
            : undefined),
          isMedia: item.isMedia,
          isLive: item.isMedia && (
            item.mediaIsLive === true
            || item.mediaLiveStatus === 'is_live'
            || item.mediaLiveStatus === 'is_upcoming'
            || item.mediaOptions?.liveFromStart === true
            || Boolean(item.mediaOptions?.liveRecordLimitSecs)
          ) ? true : undefined,
          resumable: item.resumable,
          mediaFormatSelector: formatSelector,
          mediaQuality: mediaQualityForRow(item),
          mediaOptions: item.isMedia && item.mediaOptions
            ? ((item.formats?.[item.selectedFormat ?? 0]?.type === 'Audio') && item.mediaOptions.subtitleMode === 'embed'
                ? { ...item.mediaOptions, subtitleMode: 'sidecar' as const }
                : item.mediaOptions)
            : undefined,
          decryptionConfig: item.isMedia ? item.mediaDecryptionConfig : undefined,
          isTorrent: item.isTorrent,
          torrentPath,
          torrentInfoHash: item.torrentInfoHash,
          torrentFileIndices: item.selectedTorrentFileIndices,
          torrentSeedTime: item.isTorrent && torrentSeedingEnabled ? Number(torrentSeedTime) : undefined,
          torrentSeedRatio: item.isTorrent && torrentSeedingEnabled ? Number(torrentSeedRatio) : undefined,
          torrentUploadLimit: item.isTorrent && torrentUploadLimitEnabled ? `${torrentUploadLimit}K` : undefined,
          torrentMaxPeers: item.isTorrent && torrentMaxPeers.trim() ? Number(torrentMaxPeers) : undefined,
          torrentPeerSpeedLimit: item.isTorrent
            ? normalizeSpeedLimitForBackend(torrentPeerSpeedLimit) || undefined
            : undefined,
          torrentCheckIntegrity: item.isTorrent ? torrentCheckIntegrity : undefined,
          torrentRemoveUnselectedFile: item.isTorrent && torrentRemoveUnselectedFile && hasPartialTorrentSelection(item)
            ? true
            : undefined,
          torrentEncryptionPolicy: item.isTorrent && torrentEncryptionPolicy !== TORRENT_ENCRYPTION_POLICY_DISABLED
            ? torrentEncryptionPolicy
            : undefined,
          torrentTrackers: item.isTorrent ? torrentTrackers.trim() || undefined : undefined,
          torrentExcludeTrackers: item.isTorrent ? torrentExcludeTrackers.trim() || undefined : undefined,
          torrentTrackerConnectTimeout: item.isTorrent && torrentTrackerConnectTimeout.trim()
            ? Number(torrentTrackerConnectTimeout)
            : undefined,
          torrentTrackerTimeout: item.isTorrent && torrentTrackerTimeout.trim()
            ? Number(torrentTrackerTimeout)
            : undefined,
          torrentTrackerInterval: item.isTorrent && torrentTrackerInterval.trim()
            ? Number(torrentTrackerInterval)
            : undefined,
          torrentStopTimeout: item.isTorrent && torrentStopTimeout.trim() ? Number(torrentStopTimeout) : undefined,
          torrentPrioritizePiece: item.isTorrent ? torrentPreviewPriority || undefined : undefined,
          torrentFileAllocation: item.isTorrent ? torrentFileAllocation : undefined,
          torrentWebSeeds: item.isTorrent && item.torrentFiles
            ? normalizeTorrentWebSeedDrafts(item.torrentWebSeedRows ?? [], item.torrentFiles) || undefined
            : undefined,
          size: item.size || (item.sizeBytes ? formatBytes(item.sizeBytes) : undefined),
          sizeBytes: item.sizeBytes,
          replaceExistingFingerprint: item.replaceExistingFingerprint
        };
        if (replacement) {
          // Finish fallible draft preparation before retiring the existing row.
          const store = useDownloadStore.getState();
          if (action.type === 'add-to-queue' && !store.queues.some(queue => queue.id === action.queueId)) {
            throw new Error(t($ => $.addDownloads.cannotReplace, { file: finalFile }));
          }
          await store.removeDownload(replacement.item.id, true, false, undefined, replacement);
        }
        const added = await addDownload(draft, action);
        if (!added) {
          const rejected = useDownloadStore.getState().downloads.find(download => download.id === id);
          throw new Error(rejected?.lastError || t($ => $.addDownloads.backendRejectedStart));
        }
        addedCount += 1;
        } catch (e) {
          if (item.isTorrent && allocatedId &&
              !useDownloadStore.getState().downloads.some(row => row.id === allocatedId)) {
            await invoke('remove_torrent_metadata', { id: allocatedId }).catch(error => {
              console.warn('Failed to remove cached torrent metadata after add failure:', error);
            });
          }
          console.error("Invalid URL or failed to add:", e);
          failedSourceUrls.add(normalizeComparableUrl(item.playlistSourceUrl || item.sourceUrl));
          failures.push(`${item.file}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const currentSettings = useSettingsStore.getState();
      if (
        addedCount > 0
        && currentSettings.rememberLastUsedDownloadDirectory
        && pendingLastUsedDownloadDirectoryRef.current
      ) {
        currentSettings.setLastUsedDownloadDirectory(
          pendingLastUsedDownloadDirectoryRef.current
        );
      }
      pendingLastUsedDownloadDirectoryRef.current = null;
      const newHandoffsArrivedDuringDuplicateReview = typeof snapshotRequestVersion === 'number'
        && useDownloadStore.getState().pendingAddRequestVersion > snapshotRequestVersion;
      const shouldRetainPendingOrFailedRows = failures.length > 0 || newHandoffsArrivedDuringDuplicateReview;
      const shouldAdvanceModal = addedCount > 0 || updatedCount > 0 || failures.length === 0;
      if (shouldRetainPendingOrFailedRows && shouldAdvanceModal) {
        const submittedSourceUrls = new Set(
          sourceItems
            .filter(item => item.selected !== false)
            .map(item => normalizeComparableUrl(item.playlistSourceUrl || item.sourceUrl))
            .filter(url => !failedSourceUrls.has(url))
        );
        const latestStore = useDownloadStore.getState();
        for (const [contextUrl, context] of Object.entries(latestStore.pendingAddRequestContexts)) {
          if (context?.replacesUrl && submittedSourceUrls.has(normalizeComparableUrl(context.replacesUrl))) {
            submittedSourceUrls.add(normalizeComparableUrl(contextUrl));
          }
        }
        // Only append genuinely new handoffs received after the submission
        // snapshot; never resurrect URLs the user deleted from the textarea.
        const newlyArrivedTokens = typeof snapshotRequestVersion === 'number'
          ? Object.entries(latestStore.pendingAddRequestContexts)
              .filter(([, context]) => (context?.version ?? 0) > snapshotRequestVersion)
              .map(([url]) => url)
          : [];
        const seenRemaining = new Set<string>();
        const remainingTokens = [
          ...tokenizeAddInputUrls(urlsRef.current),
          ...newlyArrivedTokens
        ].filter(token => {
          const normalized = normalizeComparableUrl(token);
          if (submittedSourceUrls.has(normalized) || seenRemaining.has(normalized)) return false;
          seenRemaining.add(normalized);
          return true;
        });
        setUrls(remainingTokens.join('\n'));
        useDownloadStore.setState(state => {
          const nextContexts: typeof state.pendingAddRequestContexts = {};
          for (const [key, value] of Object.entries(state.pendingAddRequestContexts)) {
            if (seenRemaining.has(normalizeComparableUrl(key))) {
              nextContexts[key] = value;
            }
          }
          return {
            pendingAddUrls: remainingTokens.join('\n'),
            pendingAddMediaUrls: state.pendingAddMediaUrls.filter(url => seenRemaining.has(normalizeComparableUrl(url))),
            pendingAddTorrentUrls: state.pendingAddTorrentUrls.filter(url => seenRemaining.has(normalizeComparableUrl(url))),
            pendingAddRequestContexts: nextContexts
          };
        });
        flushQueuedExtensionHandoffs(remainingTokens.length === 0 && failures.length === 0);
      } else {
        flushQueuedExtensionHandoffs(shouldAdvanceModal && failures.length === 0);
      }
      if (failures.length > 0) {
        addToast({
          message: t($ => $.addDownloads.addedWithFailures, { added: addedCount, failed: failures.length, detail: failures[0] }),
          variant: 'error',
          isActionable: true
        });
      } else if (addedCount > 0) {
        addToast({
          message: remoteNzbCount > 0 && addedCount === 1 && lastRemoteNzbId !== null
            ? t($ => $.settings.usenet.sent, { id: lastRemoteNzbId })
            : addedCount === 1
              ? t($ => $.addDownloads.addedOne)
              : t($ => $.addDownloads.addedMany, { count: addedCount }),
          variant: 'success'
        });
      } else if (updatedCount > 0) {
        addToast({
          message: updatedCount === 1
            ? t($ => $.addDownloads.updatedOne)
            : t($ => $.addDownloads.updatedMany, { count: updatedCount }),
          variant: 'success'
        });
      }
  };

  const SummaryBox = ({ title, value, icon: Icon, color }: {
    title: string;
    value: string | number;
    icon: LucideIcon;
    color: string;
  }) => (
    <div className="add-download-summary-card flex flex-col">
      <div className="flex items-center gap-1.5 text-text-muted mb-1">
        <Icon size={12} className={color} />
        <span className="text-[10px] font-semibold uppercase tracking-wider">{title}</span>
      </div>
      <span className="text-sm font-semibold text-text-primary truncate">{value}</span>
    </div>
  );

  const toggleRowSelection = (index: number) => {
    setParsedItems(items => items.map((item, itemIndex) =>
      itemIndex === index ? { ...item, selected: item.selected === false } : item
    ));
  };

  const toggleAllRows = () => {
    setParsedItems(items => {
      const shouldSelect = items.some(item => item.selected === false);
      return items.map(item => ({ ...item, selected: shouldSelect }));
    });
  };

  const updateMediaModeForRow = (index: number, mediaMode: MediaMode) => {
    const targetRow = parsedItemsRef.current[index];
    if (targetRow && mediaMode === 'file') {
      latestPlaylistRequestRef.current.delete(targetRow.sourceUrl);
      playlistMediaSelectionsRef.current.delete(targetRow.sourceUrl);
      setPlaylistExpansions(current => {
        if (!(targetRow.sourceUrl in current)) return current;
        const next = { ...current };
        delete next[targetRow.sourceUrl];
        return next;
      });
    }
    setParsedItems(items => items.map((item, itemIndex) =>
      itemIndex === index ? applyMediaModeToRow(item, mediaMode) : item
    ));
  };

  const updateSelectedMediaMode = (mediaMode: MediaMode) => {
    if (selectedItemIndex === null) return;
    updateMediaModeForRow(selectedItemIndex, mediaMode);
  };

  const clearPlaylistMediaSelection = (sourceUrl: string | undefined) => {
    if (!sourceUrl) return;
    playlistMediaSelectionsRef.current.delete(sourceUrl);
    setPlaylistMediaTypeSelections(current => {
      if (!(sourceUrl in current)) return current;
      const next = { ...current };
      delete next[sourceUrl];
      return next;
    });
  };

  const selectMediaFormat = (index: number) => {
    if (selectedItemIndex === null) return;
    const selectedItem = parsedItems[selectedItemIndex];
    const format = selectedItem?.formats?.[index];
    if (!selectedItem || !format) return;
    clearPlaylistMediaSelection(selectedItem.playlistSourceUrl);

    setParsedItems(items => items.map((item, itemIndex) =>
      itemIndex === selectedItemIndex
        ? {
            ...item,
            selectedFormat: index,
            size: format.bytes ? format.detail : undefined,
            sizeBytes: format.bytes || undefined,
            file: mediaFileNameForSelectedFormat(item.file, {
              formats: item.formats,
              selectedFormat: index
            })
          }
        : item
    ));
  };

  const toggleTorrentFile = (index: number) => {
    if (selectedItemIndex === null) return;
    setParsedItems(items => items.map((item, itemIndex) => {
      if (itemIndex !== selectedItemIndex || !item.torrentFiles?.length) return item;
      const allIndices = item.torrentFiles.map(file => file.index);
      const selectedIndices = item.selectedTorrentFileIndices ?? allIndices;
      if (selectedIndices.length === 1 && selectedIndices[0] === index) return item;
      const next = selectedIndices.includes(index)
        ? selectedIndices.filter(value => value !== index)
        : [...selectedIndices, index].sort((left, right) => left - right);
      return {
        ...item,
        selectedTorrentFileIndices: next.length === allIndices.length ? undefined : next
      };
    }));
  };

  const selectedItems = parsedItems.filter(item => item.selected !== false);
  const hasPartialTorrentSelection = (item: AddDownloadDraftRow): boolean => {
    if (!item.isTorrent || !item.torrentFiles?.length) return false;
    const selected = item.selectedTorrentFileIndices;
    return Boolean(selected && selected.length > 0 && selected.length < item.torrentFiles.length);
  };
  const selectedItem = selectedItemIndex === null ? undefined : parsedItems[selectedItemIndex];
  const selectedMediaRouteEligible = isHttpMediaRouteUrl(selectedItem?.sourceUrl || '');
  const selectedItemIsTorrent = selectedItem?.isTorrent === true;
  const mirrorTarget = selectedItems.length === 1
    && !selectedItems[0].isTorrent && !selectedItems[0].isMedia
    ? selectedItems[0]
    : undefined;
  const mirrors = mirrorDraft?.sourceUrl === mirrorTarget?.sourceUrl ? mirrorDraft?.text ?? '' : '';
  let normalizedMirrors: string | undefined;
  let mirrorsValidationError: string | null = null;
  if (mirrors.trim()) {
    try {
      normalizedMirrors = normalizeAndValidateMirrors(mirrors);
    } catch {
      mirrorsValidationError = t($ => $.addDownloads.mirrorsInvalid);
    }
  }
  const configuredMirrorCount = normalizedMirrors
    ? normalizedMirrors.split('\n').length
    : 0;
  const hasSftpRows = parsedItems.some(item => item.selected !== false
    && !item.isTorrent
    && item.sourceUrl.trim().toLowerCase().startsWith('sftp:'));
  const selectedPlaylistSourceUrl = selectedItem?.playlistSourceUrl;
  const selectedPlaylistRows = selectedPlaylistSourceUrl
    ? parsedItems.filter(item => item.playlistSourceUrl === selectedPlaylistSourceUrl && item.selected !== false)
    : [];
  const selectedPlaylistReadyRows = selectedPlaylistRows.filter(item =>
    item.isMedia && item.status === 'ready' && Boolean(item.formats?.length)
  );
  const selectedPlaylistFormatObject = selectedItem?.formats?.[selectedItem.selectedFormat ?? -1]
    || selectedPlaylistReadyRows[0]?.formats?.[selectedPlaylistReadyRows[0].selectedFormat ?? -1];
  const detectedPlaylistMediaType = selectedPlaylistFormatObject
    ? mediaTypeForFormat(selectedPlaylistFormatObject)
    : 'Video';
  const playlistVideoFormatOptions = commonMediaFormatsForRows(selectedPlaylistRows, 'Video');
  const playlistAudioFormatOptions = commonMediaFormatsForRows(selectedPlaylistRows, 'Audio');
  const requestedPlaylistMediaType = selectedPlaylistSourceUrl
    ? playlistMediaTypeSelections[selectedPlaylistSourceUrl]
    : undefined;
  const selectedPlaylistMediaType = requestedPlaylistMediaType === 'Audio' && playlistAudioFormatOptions.length > 0
    ? 'Audio'
      : requestedPlaylistMediaType === 'Video' && playlistVideoFormatOptions.length > 0
      ? 'Video'
      : detectedPlaylistMediaType === 'Audio' && playlistAudioFormatOptions.length > 0
        ? 'Audio'
        : playlistVideoFormatOptions.length > 0 ? 'Video' : 'Audio';
  const playlistFormatOptions = selectedPlaylistMediaType === 'Audio'
    ? playlistAudioFormatOptions
    : playlistVideoFormatOptions;
  const hasPlaylistFormatOptions = playlistVideoFormatOptions.length > 0
    || playlistAudioFormatOptions.length > 0;
  const currentPlaylistFormat = selectedPlaylistFormatObject
    ? mediaFormatForFormat(selectedPlaylistFormatObject)
    : undefined;
  const selectedPlaylistFormat = currentPlaylistFormat && playlistFormatOptions.includes(currentPlaylistFormat)
    ? currentPlaylistFormat
    : playlistFormatOptions[0];
  const playlistQualityOptions = selectedPlaylistFormat
    ? commonMediaQualitiesForRows(
        selectedPlaylistRows,
        selectedPlaylistMediaType,
        selectedPlaylistFormat
      )
    : [];
  const playlistSelectionForRow = (row: AddDownloadDraftRow): MediaSelection | undefined => {
    const format = row.formats?.[row.selectedFormat ?? -1];
    return format ? {
      mediaType: mediaTypeForFormat(format),
      format: mediaFormatForFormat(format),
      quality: mediaQualityForFormat(format)
    } : undefined;
  };
  const appliedPlaylistSelection = selectedPlaylistReadyRows.length > 0
    ? (() => {
        const firstSelection = playlistSelectionForRow(selectedPlaylistReadyRows[0]);
        return firstSelection && selectedPlaylistReadyRows.every(row => {
          const selection = playlistSelectionForRow(row);
          return selection?.mediaType === firstSelection.mediaType
            && selection.format === firstSelection.format
            && selection.quality === firstSelection.quality;
        })
          ? firstSelection
          : undefined;
      })()
    : undefined;
  const appliedPlaylistFormat = selectedPlaylistReadyRows.length > 0
    ? (() => {
        const firstSelection = playlistSelectionForRow(selectedPlaylistReadyRows[0]);
        return firstSelection
          && firstSelection.mediaType === selectedPlaylistMediaType
          && selectedPlaylistReadyRows.every(row => {
            const selection = playlistSelectionForRow(row);
            return selection?.mediaType === selectedPlaylistMediaType
              && selection.format === firstSelection.format;
          })
          ? firstSelection.format
          : undefined;
      })()
    : undefined;
  const applyPlaylistMediaSelection = (selection: MediaSelection) => {
    if (!selectedPlaylistSourceUrl) return;
    playlistMediaSelectionsRef.current.set(selectedPlaylistSourceUrl, selection);
    setPlaylistMediaTypeSelections(current => ({
      ...current,
      [selectedPlaylistSourceUrl]: selection.mediaType
    }));
    const selectedIds = selectedPlaylistReadyRows.map(item => item.id);
    setParsedItems(items => selectExactMediaSelection(items, selectedIds, selection));
  };
  const applyPlaylistMediaQuality = (quality: string) => {
    if (!selectedPlaylistFormat) return;
    applyPlaylistMediaSelection({
      mediaType: selectedPlaylistMediaType,
      format: selectedPlaylistFormat,
      quality
    });
  };
  const applyPlaylistMediaFormat = (format: string) => {
    const qualityOptions = commonMediaQualitiesForRows(
      selectedPlaylistRows,
      selectedPlaylistMediaType,
      format
    );
    const currentQuality = appliedPlaylistSelection?.quality
      || mediaQualityForRow(selectedPlaylistReadyRows[0]);
    const quality = currentQuality && qualityOptions.includes(currentQuality)
      ? currentQuality
      : qualityOptions[0];
    if (!quality) return;
    applyPlaylistMediaSelection({
      mediaType: selectedPlaylistMediaType,
      format,
      quality
    });
  };
  const allRowsSelected = parsedItems.length > 0 && selectedItems.length === parsedItems.length;
  const requiredBytes = selectedItems.reduce((acc, item) => acc + (item.sizeBytes || 0), 0);
  const hasApproximateSize = selectedItems.some(item =>
    item.formats?.[item.selectedFormat ?? -1]?.isApproximate
  );
  const requiredStr = requiredBytes > 0
    ? `${hasApproximateSize ? '~' : ''}${requiredBytes < 1024 * 1024 ? `${(requiredBytes / 1024).toFixed(1)} KB`
       : requiredBytes < 1024 * 1024 * 1024 ? `${(requiredBytes / 1024 / 1024).toFixed(1)} MB`
       : `${(requiredBytes / 1024 / 1024 / 1024).toFixed(2)} GB`}`
    : 'Unknown';
  const canSubmit = canSubmitMetadataRows(parsedItems) && !mirrorsValidationError;
  const metadataRefreshableCount = selectedItems.filter(isMetadataRefreshableRow).length;
  const failedMediaMetadataCount = selectedItems.filter(
    item => item.status === 'metadata-error'
      && item.isMedia
      && !isYtDlpDefaultMediaFormatSelected(item)
  ).length;
  const blockedMetadataCount = selectedItems.filter(
    item => item.metadataBlockedReason === 'unsafe-url'
  ).length;
  const fallbackMetadataCount = selectedItems.filter(item =>
    (item.status === 'fallback'
      || (item.status === 'metadata-error' && !item.isMedia)
      || isYtDlpDefaultMediaFormatSelected(item))
    && item.metadataBlockedReason !== 'unsafe-url'
  ).length;
  const readyMetadataCount = selectedItems.filter(item => item.status === 'ready').length;
  const hasCustomTorrentOptions = Boolean(
    torrentMaxPeers.trim()
    || torrentPeerSpeedLimit.trim()
    || torrentCheckIntegrity
    || torrentRemoveUnselectedFile
    || torrentEncryptionPolicy !== TORRENT_ENCRYPTION_POLICY_DISABLED
    || torrentTrackers.trim()
    || torrentExcludeTrackers.trim()
    || torrentTrackerConnectTimeout.trim()
    || torrentTrackerTimeout.trim()
    || (torrentTrackerInterval.trim() && normalizeTorrentTrackerInterval(torrentTrackerInterval) !== 0)
    || (torrentStopTimeout.trim() && Number(torrentStopTimeout) !== 0)
    || torrentFileAllocation !== 'none'
    || torrentPreviewHeadEnabled
    || torrentPreviewTailEnabled
    || parsedItems.some(item => item.selected !== false && item.isTorrent && (item.torrentWebSeedRows?.length ?? 0) > 0)
  );
  const localizedSelectedSummary = t($ => $.addDownloads.selectedSummary, {
    ready: readyMetadataCount,
    fallback: fallbackMetadataCount,
    mediaRetry: failedMediaMetadataCount,
    blocked: blockedMetadataCount,
  });
  const activePlaylistUrls = new Set(
    tokenizeAddInputUrls(urls).map(normalizeComparableUrl)
  );
  const playlistSummaries = Object.entries(playlistExpansions)
    .filter(([sourceUrl]) => activePlaylistUrls.has(sourceUrl));
  const pluralMessage = (
    count: number,
    one: () => string,
    few: () => string,
    many: () => string
  ): string => {
    switch (localePluralVariant(i18n.language, count)) {
      case 'one': return one();
      case 'few': return few();
      case 'many': return many();
    }
  };
  const metadataSummary = (() => {
    const summary = metadataSummaryState(parsedItems);
    switch (summary.type) {
      case 'empty': return t($ => $.addDownloads.pasteOneOrMore);
      case 'none-selected': return t($ => $.addDownloads.selectAtLeastOne);
      case 'invalid': return pluralMessage(
        summary.count,
        () => t($ => $.addDownloads.correctInvalidOne, { count: summary.count }),
        () => t($ => $.addDownloads.correctInvalidFew, { count: summary.count }),
        () => t($ => $.addDownloads.correctInvalidMany, { count: summary.count })
      );
      case 'loading': return pluralMessage(
        summary.count,
        () => t($ => $.addDownloads.waitingForMetadataOne, { count: summary.count }),
        () => t($ => $.addDownloads.waitingForMetadataFew, { count: summary.count }),
        () => t($ => $.addDownloads.waitingForMetadataMany, { count: summary.count })
      );
      case 'unsafe': return pluralMessage(
        summary.count,
        () => t($ => $.addDownloads.removeUnsafeOne, { count: summary.count }),
        () => t($ => $.addDownloads.removeUnsafeFew, { count: summary.count }),
        () => t($ => $.addDownloads.removeUnsafeMany, { count: summary.count })
      );
      case 'media-error': return pluralMessage(
        summary.count,
        () => t($ => $.addDownloads.mediaMetadataUnavailableSummaryOne, { count: summary.count }),
        () => t($ => $.addDownloads.mediaMetadataUnavailableSummaryFew, { count: summary.count }),
        () => t($ => $.addDownloads.mediaMetadataUnavailableSummaryMany, { count: summary.count })
      );
      case 'all-error': return t($ => $.addDownloads.metadataUnavailableFallback);
      case 'fallback': return pluralMessage(
        summary.ready,
        () => t($ => $.addDownloads.fallbackReadyOne, { ready: summary.ready, failed: summary.failed }),
        () => t($ => $.addDownloads.fallbackReadyFew, { ready: summary.ready, failed: summary.failed }),
        () => t($ => $.addDownloads.fallbackReadyMany, { ready: summary.ready, failed: summary.failed })
      );
      case 'ready': return pluralMessage(
        summary.count,
        () => t($ => $.addDownloads.readyToAddOne, { count: summary.count }),
        () => t($ => $.addDownloads.readyToAddFew, { count: summary.count }),
        () => t($ => $.addDownloads.readyToAddMany, { count: summary.count })
      );
    }
  })();

  return (
    <>
      {pendingConfirmDialog && (
        <AddModalConfirmDialog
          title={
            pendingConfirmDialog.kind === 'discard'
              ? t($ => $.properties.discardChanges)
              : t($ => $.addDownloads.torrentRemoveUnselectedFile)
          }
          message={pendingConfirmDialog.message}
          cancelLabel={t($ => $.actions.cancel)}
          continueLabel={t($ => $.actions.continue)}
          onCancel={() => setPendingConfirmDialog(null)}
          onConfirm={() => {
            const currentDialog = pendingConfirmDialog;
            setPendingConfirmDialog(null);
            if (currentDialog.kind === 'discard') {
              toggleAddModal(false);
              return;
            }
            if (isSubmittingRef.current) return;
            void handleAction(currentDialog.action, { skipTorrentRemoveConfirm: true });
          }}
        />
      )}
      {showingDuplicates && (
        <DuplicateResolutionModal 
          conflicts={conflicts} 
          onConfirm={(resolutions) => {
            if (isSubmittingRef.current) return;
            const releaseDownloadWork = beginDownloadWork();
            if (!releaseDownloadWork) {
              flushQueuedExtensionHandoffs();
              return;
            }
            const snapshot = pendingDuplicateItemsRef.current ?? undefined;
            const snapshotVersion = duplicateSnapshotVersionRef.current;
            const snapshotOptions = pendingDuplicateOptionsRef.current ?? undefined;
            pendingDuplicateItemsRef.current = null;
            duplicateSnapshotVersionRef.current = null;
            pendingDuplicateOptionsRef.current = null;
            isSubmittingRef.current = true;
            setPendingAddModalBusy(true);
            setShowingDuplicates(false);
            setIsSubmitting(true);
            void executeAddDownloads(
              pendingAction,
              resolvedLocation,
              pendingUseSharedDestination,
              resolutions,
              pendingDestinationOverrides,
              pendingGroup,
              snapshot,
              snapshotVersion,
              snapshotOptions
            )
              .catch(error => {
                addToast({
                  message: t($ => $.addDownloads.duplicateResolveFailed, { detail: String(error) }),
                  variant: 'error',
                  isActionable: true
                });
              })
              .finally(() => {
                releaseDownloadWork();
                flushQueuedExtensionHandoffs();
                isSubmittingRef.current = false;
                setIsSubmitting(false);
              });
          }}
          onCancel={() => {
            pendingDuplicateItemsRef.current = null;
            duplicateSnapshotVersionRef.current = null;
            pendingDuplicateOptionsRef.current = null;
            setShowingDuplicates(false);
            flushQueuedExtensionHandoffs();
          }} 
        />
      )}
    <div
      className="app-modal-backdrop fixed inset-0 z-50 flex items-center justify-center"
      onClick={(event) => {
        if (event.target === event.currentTarget) closeModalFromDismissAction();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-downloads-modal-title"
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        data-modal-surface="true"
        className="app-modal add-download-modal flex flex-col overflow-hidden text-sm"
      >

        {/* Main Content Split */}
        <div className="flex flex-1 min-h-0 overflow-hidden">

          {/* Left Column: URLs and Preview */}
          <div className="add-download-left w-[55%] flex flex-col">
            <div className="add-download-pane p-5 flex-1 min-h-0 min-w-0 flex flex-col gap-5">

              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <div className="add-download-section-title flex items-center gap-2">
                    <Link size={16} className="text-blue-500" />
                    <span id="add-downloads-modal-title">{t($ => $.addDownloads.downloadLinks)}</span>
                  </div>
                </div>
                <textarea
                  id="add-download-links-input"
                  aria-describedby="add-download-links-hint"
                  disabled={isSubmitting}
                  className={`add-download-control add-download-links-input w-full h-24 p-3 text-[13px] resize-none ${
                    isRtl ? 'add-download-links-input--rtl' : ''
                  }`}
                  placeholder={t($ => $.addDownloads.pastePlaceholder)}
                  value={urls}
                  onChange={(e) => setUrls(e.target.value)}
                />
                <div className="add-download-url-meta px-1">
                  <p id="add-download-links-hint" className="add-download-input-hint min-w-0 flex-1 text-[10px] leading-4 text-text-muted">
                    {t($ => $.addDownloads.pasteHint)}
                  </p>
                  {usenetEnabled && (
                    <button type="button" disabled={isSubmitting}
                      onClick={() => void startNzbFile()}
                      className="add-download-link-button flex items-center gap-1.5 text-[11px] font-medium"
                    >
                      <FolderPlus size={12} /> {t($ => $.settings.usenet.startNzb)}
                    </button>
                  )}
                  {remoteUsenetServer && (
                    <button type="button" disabled={isSubmitting}
                      onClick={() => void startNzbFile(undefined, true)}
                      className="add-download-link-button flex items-center gap-1.5 text-[11px] font-medium"
                      title={remoteUsenetServer.server}
                    >
                      <FolderPlus size={12} /> {t($ => $.addDownloads.sendNzbToRemote, { server: remoteUsenetServer.server })}
                    </button>
                  )}
                  {tokenizeAddInputUrls(urls).some(isLocalNzbPath) && (usenetEnabled || remoteUsenetServer) && (
                    <button type="button" disabled={isSubmitting}
                      onClick={() => {
                        const localNzb = tokenizeAddInputUrls(urls).find(isLocalNzbPath);
                        if (!localNzb) return;
                        void startNzbFile(localNzb, !usenetEnabled && Boolean(remoteUsenetServer));
                      }}
                      className="add-download-link-button flex items-center gap-1.5 text-[11px] font-medium text-accent"
                    >
                      <FolderPlus size={12} /> {usenetEnabled ? t($ => $.addDownloads.sendNzbManaged) : t($ => $.addDownloads.sendNzbToRemote, { server: remoteUsenetServer!.server })}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void addTorrentFiles()}
                    className="add-download-link-button flex items-center gap-1.5 text-[11px] font-medium"
                  >
                    <FolderPlus size={12} /> {t($ => $.addDownloads.chooseTorrentFiles)}
                  </button>
                </div>
                {playlistSummaries.map(([sourceUrl, playlist]) => {
                  const total = playlist.entry_count || playlist.entries.length;
                  return (
                    <p key={sourceUrl} className="px-1 text-[11px] text-purple-500 dark:text-purple-400">
                      {t($ => $.addDownloads.playlistSummary, {
                        title: playlist.title,
                        loaded: playlist.entries.length,
                        total: total > playlist.entries.length ? ` of ${total}` : '',
                        truncated: playlist.truncated ? t($ => $.addDownloads.safeEntryLimit) : '',
                        skipped: playlist.skipped_entries > 0 ? `; ${playlist.skipped_entries} skipped, unavailable, duplicated, or outside the safe limit` : '',
                      })}.
                    </p>
                  );
                })}
                <div
                  className="add-download-selection-summary px-1"
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                >
                  <span className="sr-only">{localizedSelectedSummary}</span>
                  <div className="add-download-selection-status" aria-hidden="true">
                    <span className="add-download-status-chip" data-tone="ready">
                      <strong>{readyMetadataCount}</strong>
                      <span>{t($ => $.addDownloads.selectedSummaryReady)}</span>
                    </span>
                    <span className="add-download-status-chip" data-tone="fallback">
                      <strong>{fallbackMetadataCount}</strong>
                      <span>{t($ => $.addDownloads.selectedSummaryFallback)}</span>
                    </span>
                    <span className="add-download-status-chip" data-tone="media-retry">
                      <strong>{failedMediaMetadataCount}</strong>
                      <span>{t($ => $.addDownloads.selectedSummaryMediaRetry)}</span>
                    </span>
                    <span className="add-download-status-chip" data-tone="blocked">
                      <strong>{blockedMetadataCount}</strong>
                      <span>{t($ => $.addDownloads.selectedSummaryBlocked)}</span>
                    </span>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-4 gap-3">
                <SummaryBox title={t($ => $.addDownloads.files)} value={selectedItems.length === parsedItems.length ? parsedItems.length : `${selectedItems.length}/${parsedItems.length}`} icon={FileText} color="text-blue-500" />
                <SummaryBox title={t($ => $.addDownloads.required)} value={requiredStr === 'Unknown' ? t($ => $.addDownloads.unknown) : requiredStr} icon={Database} color="text-orange-500" />
                <SummaryBox title={t($ => $.addDownloads.free)} value={freeSpace === 'Unknown' ? t($ => $.addDownloads.unknown) : freeSpace} icon={HardDrive} color="text-green-500" />
                <SummaryBox title={t($ => $.addDownloads.unknown)} value={selectedItems.filter(i => !i.sizeBytes).length} icon={FileText} color="text-purple-500" />
              </div>

              <div className="flex flex-col gap-2 flex-1 min-h-0 min-w-0 overflow-hidden">
                <div className="add-download-preview-heading flex flex-wrap items-center justify-between gap-2">
                  <div className="add-download-section-title flex items-center gap-2">
                    <ArrowRight size={16} className="text-blue-500" />
                    {t($ => $.addDownloads.preview)}
                  </div>
                  <div className="add-download-preview-actions flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setParsedItems(rows => refreshFailedMetadataRows(rows, true))}
                      disabled={metadataRefreshableCount === 0}
                      className="add-download-link-button flex items-center gap-1.5 text-[11px] font-medium"
                    >
                      <RefreshCw size={12} /> {t($ => $.addDownloads.refreshMetadata)}
                    </button>
                    <button
                      type="button"
                      onClick={toggleAllRows}
                      disabled={parsedItems.length === 0}
                      className="add-download-link-button text-[11px] font-medium"
                    >
                      {allRowsSelected ? t($ => $.addDownloads.clearSelection) : t($ => $.addDownloads.selectAll)}
                    </button>
                  </div>
                </div>
                <div className="add-download-preview flex-1 min-h-0 min-w-0 overflow-hidden flex flex-col">
                  <div className="add-download-preview-header px-3 py-2 flex text-[11px] font-semibold text-text-muted uppercase tracking-wider">
                    <div className="flex-[2]">{t($ => $.addDownloads.file)}</div>
                    <div className="flex-1">{t($ => $.addDownloads.size)}</div>
                    <div className="flex-[1.5]">{t($ => $.addDownloads.status)}</div>
                  </div>
                  <div className="flex-1 min-h-0 min-w-0 overflow-y-auto p-2 space-y-1" role="list" aria-label={t($ => $.addDownloads.downloadPreview)}>
                    {parsedItems.length === 0 ? (
                      <div className="add-download-empty h-full flex items-center justify-center text-text-muted text-xs">
                        {t($ => $.addDownloads.noLinks)}
                      </div>
                    ) : (
                      parsedItems.map((item, i) => (
                        <AddDownloadPreviewRow
                          key={item.id}
                          file={item.file}
                          selected={item.selected !== false}
                          detailsSelected={selectedItemIndex === i}
                          selectionLabel={t($ => $.addDownloads.selectItem, { file: item.file })}
                          onToggleSelection={() => toggleRowSelection(i)}
                          onSelectDetails={() => setSelectedItemIndex(i)}
                          details={(
                            <span className="flex items-center w-full">
                            <span className="flex-[2] min-w-0 flex items-center gap-2 text-text-primary font-medium truncate pe-2" title={item.file}>
                              <span className="truncate">{item.file}</span>
                              {item.isMedia && item.status === 'ready' && mediaQualityForRow(item) ? (
                                <span className="add-download-quality-chip shrink-0" title={t($ => $.addDownloads.quality)}>
                                  {mediaQualityForRow(item)}
                                </span>
                              ) : null}
                            </span>
                            <span className={`flex-1 font-mono ${isAddDownloadMetadataLoading(item) ? 'text-text-muted/50' : 'text-text-muted'}`}>{item.size || t($ => $.addDownloads.unknown)}</span>
                            <span className={`flex-[1.5] font-medium ${((isAddDownloadMetadataError(item) && !isYtDlpDefaultMediaFormatSelected(item)) || item.status === 'invalid') ? 'text-red-500' : isAddDownloadMetadataLoading(item) ? 'text-orange-400' : 'text-blue-500'}`}>
                              {isAddDownloadMetadataLoading(item) ? (
                                <span className="flex items-center gap-1.5">
                                  <RefreshCw size={12} className="animate-spin" /> {item.isPlaylist ? t($ => $.addDownloads.fetchingPlaylist) : t($ => $.addDownloads.fetching)}
                                </span>
                              ) : (
                                isYtDlpDefaultMediaFormatSelected(item)
                                  ? t($ => $.addDownloads.defaultMediaFormat)
                                  : item.status === 'fallback'
                                  ? t($ => $.addDownloads.fallback)
                                  : isAddDownloadMetadataError(item)
                                  ? item.status === 'metadata-error'
                                    ? item.metadataBlockedReason === 'unsafe-url'
                                      ? t($ => $.addDownloads.unsafeUrl)
                                      : item.metadataBlockedReason === 'cookie-permission'
                                        ? mediaMetadataErrorLabel(item.metadataBlockedReason)
                                        : item.isPlaylist
                                          ? t($ => $.addDownloads.playlistFailed)
                                          : item.isMedia
                                            ? mediaMetadataErrorLabel(item.metadataBlockedReason)
                                            : t($ => $.addDownloads.fallback)
                                    : t($ => $.addDownloads.metadataFailed)
                                  : item.status === 'invalid'
                                    ? t($ => $.addDownloads.invalid)
                                  : t($ => $.addDownloads.ready)
                              )}
                            </span>
                            </span>
                          )}
                          mediaControl={!item.isTorrent ? (
                            <button
                              type="button"
                              className={`app-icon-button h-6 w-6 shrink-0 ${item.mediaMode === 'media' ? 'text-blue-500' : ''}`}
                              aria-label={t($ => $.addDownloads.treatAsMedia)}
                              aria-pressed={item.mediaMode === 'media'}
                              title={t($ => $.addDownloads.treatAsMedia)}
                              disabled={!isHttpMediaRouteUrl(item.sourceUrl) || item.status === 'invalid'}
                              onClick={() => updateMediaModeForRow(i, 'media')}
                            >
                              <Video size={13} aria-hidden="true" />
                            </button>
                          ) : undefined}
                        />
                      ))
                    )}
                  </div>
                </div>
              </div>

            </div>
          </div>

          {/* Right Column: Settings */}
          <div className="add-download-settings w-[45%] flex flex-col overflow-y-auto">
            <div className="p-6 space-y-5">

              {selectedItemIndex !== null
                && parsedItems[selectedItemIndex]
                && !parsedItems[selectedItemIndex].isTorrent
                && parsedItems[selectedItemIndex].status !== 'invalid' && (
                <section className="add-download-section relative overflow-hidden p-4">
                  <div className="add-download-section-title flex items-center gap-2 mb-3">
                    <Video size={16} className="text-blue-500" /> {t($ => $.addDownloads.mediaHandling)}
                  </div>
                  <div
                    className="flex flex-wrap gap-1.5"
                    role="group"
                    aria-label={t($ => $.addDownloads.mediaHandling)}
                    aria-describedby={!selectedMediaRouteEligible ? 'add-download-media-mode-note' : undefined}
                  >
                    <button
                      type="button"
                      aria-pressed={(parsedItems[selectedItemIndex].mediaMode || 'auto') === 'auto'}
                      onClick={() => updateSelectedMediaMode('auto')}
                      className={`add-download-button add-download-button-secondary px-2.5 py-1 text-[11px] font-medium ${(parsedItems[selectedItemIndex].mediaMode || 'auto') === 'auto' ? 'border-blue-500 text-blue-500' : ''}`}
                    >
                      {t($ => $.addDownloads.mediaModeAuto)}
                    </button>
                    <button
                      type="button"
                      aria-pressed={parsedItems[selectedItemIndex].mediaMode === 'media'}
                      aria-disabled={!selectedMediaRouteEligible}
                      disabled={!selectedMediaRouteEligible}
                      onClick={() => updateSelectedMediaMode('media')}
                      className={`add-download-button add-download-button-secondary px-2.5 py-1 text-[11px] font-medium ${parsedItems[selectedItemIndex].mediaMode === 'media' ? 'border-blue-500 text-blue-500' : ''}`}
                    >
                      {t($ => $.addDownloads.treatAsMedia)}
                    </button>
                    <button
                      type="button"
                      aria-pressed={parsedItems[selectedItemIndex].mediaMode === 'file'}
                      onClick={() => updateSelectedMediaMode('file')}
                      className={`add-download-button add-download-button-secondary px-2.5 py-1 text-[11px] font-medium ${parsedItems[selectedItemIndex].mediaMode === 'file' ? 'border-blue-500 text-blue-500' : ''}`}
                    >
                      {t($ => $.addDownloads.treatAsFile)}
                    </button>
                  </div>
                  {!selectedMediaRouteEligible && (
                    <p id="add-download-media-mode-note" className="mt-2 text-[10px] text-text-muted">
                      {t($ => $.addDownloads.mediaModeUnavailable)}
                    </p>
                  )}
                  {selectedItemIndex !== null
                    && parsedItems[selectedItemIndex]?.isMedia
                    && isAddDownloadMetadataError(parsedItems[selectedItemIndex])
                    && (canUseYtDlpDefaultMediaFormat(parsedItems[selectedItemIndex])
                      || isYtDlpDefaultMediaFormatSelected(parsedItems[selectedItemIndex])) && (
                    <div className="mt-3 rounded-md border border-blue-500/30 bg-blue-500/5 p-2.5 text-[11px] text-text-secondary">
                      {isYtDlpDefaultMediaFormatSelected(parsedItems[selectedItemIndex]) ? (
                        <p role="status">{t($ => $.addDownloads.defaultMediaFormatSelected)}</p>
                      ) : (
                        <>
                          <p className="mb-2">{t($ => $.addDownloads.defaultMediaFormatFallbackDescription)}</p>
                          <button
                            type="button"
                            disabled={isSubmitting}
                            onClick={() => {
                              const selectedRow = parsedItems[selectedItemIndex];
                              setParsedItems(current => updateRowIfCurrent(
                                current,
                                selectedRow.id,
                                selectedRow.sourceUrl,
                                selectedRow.generation,
                                selectYtDlpDefaultMediaFormat
                              ));
                            }}
                            className="add-download-button add-download-button-secondary px-2.5 py-1 text-[11px] font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            {t($ => $.addDownloads.useDefaultMediaFormat)}
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </section>
              )}

              {selectedItemIndex !== null && parsedItems[selectedItemIndex]?.isTorrent && (
                <section className="add-download-section relative overflow-hidden p-4">
                  <div className="add-download-section-title flex items-center gap-2 mb-3">
                    <FileText size={16} className="text-blue-500" /> {t($ => $.addDownloads.torrentFiles)}
                  </div>
                  {parsedItems[selectedItemIndex].torrentFiles?.length ? (
                    <div
                      className="flex flex-col gap-1 max-h-64 overflow-y-auto pe-1"
                      role="group"
                      aria-label={t($ => $.addDownloads.torrentFiles)}
                    >
                      {(() => {
                        const selectedSet = parsedItems[selectedItemIndex].selectedTorrentFileIndices
                          ? new Set(parsedItems[selectedItemIndex].selectedTorrentFileIndices)
                          : null;
                        return parsedItems[selectedItemIndex].torrentFiles!.map(file => {
                          const checked = !selectedSet || selectedSet.has(file.index);
                          return (
                            <div
                              key={file.index}
                              className="flex min-w-0 items-center gap-2 rounded px-2 py-1.5 text-xs text-text-secondary hover:bg-item-hover"
                            >
                              <label className="flex min-w-0 flex-1 items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => toggleTorrentFile(file.index)}
                                  aria-label={file.path}
                                  className="accent-blue-500"
                                />
                                <span className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap" dir="ltr" title={file.path}>{file.path}</span>
                                <span className="font-mono text-text-muted shrink-0">{formatBytes(file.length)}</span>
                              </label>
                              <button
                                type="button"
                                className="app-icon-button shrink-0"
                                aria-label={t($ => $.downloadTable.copyFilePath)}
                                title={t($ => $.downloadTable.copyFilePath)}
                                onClick={event => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  void copyTorrentFilePath(file.path);
                                }}
                              >
                                <Copy size={13} aria-hidden="true" />
                              </button>
                            </div>
                          );
                        });
                      })()}
                    </div>
                  ) : isAddDownloadMetadataLoading(parsedItems[selectedItemIndex]) ? (
                    <div className="flex items-center gap-2 text-xs text-orange-400" aria-live="polite">
                      <RefreshCw size={14} className="animate-spin" />
                      <span>{t($ => $.addDownloads.fetching)}</span>
                    </div>
                  ) : isAddDownloadMetadataError(parsedItems[selectedItemIndex]) ? (
                    <div className="flex items-center gap-2 text-xs text-red-500" aria-live="polite">
                      <span>{t($ => $.addDownloads.metadataFailed)}</span>
                    </div>
                  ) : (
                    <p className="text-xs text-text-muted">
                      {t($ => $.addDownloads.torrentMetadataPending)}
                    </p>
                  )}
                </section>
              )}

              {selectedItemIndex !== null && parsedItems[selectedItemIndex]?.isTorrent && (
                <section className="add-download-section relative overflow-hidden p-4">
                  <div className="add-download-section-title flex items-center gap-2 mb-3">
                    <HardDrive size={16} className="text-blue-500" /> {t($ => $.addDownloads.torrentSeeding)}
                  </div>
                  <div className="space-y-3 text-xs">
                    <label className="flex items-center gap-2 text-text-primary">
                      <input
                        type="checkbox"
                        checked={torrentSeedingEnabled}
                        onChange={event => setTorrentSeedingEnabled(event.target.checked)}
                        className="accent-blue-500"
                      />
                      {t($ => $.addDownloads.seedAfterDownload)}
                    </label>
                    {torrentSeedingEnabled ? (
                      <div className="grid grid-cols-[1fr_auto] gap-2 items-center">
                        <label htmlFor="torrent-seed-time" className="text-text-muted">{t($ => $.addDownloads.seedTime)}</label>
                        <div className="flex items-center gap-1.5">
                          <input
                            id="torrent-seed-time"
                            type="number"
                            min={1}
                            step={1}
                            value={torrentSeedTime}
                            onChange={event => setTorrentSeedTime(event.target.value)}
                            dir="ltr"
                            className="app-control w-20 px-2 py-1 text-end font-mono"
                          />
                          <span className="text-text-muted">{t($ => $.addDownloads.minutes)}</span>
                        </div>
                        <label htmlFor="torrent-seed-ratio" className="text-text-muted">{t($ => $.addDownloads.seedRatio)}</label>
                        <input
                          id="torrent-seed-ratio"
                          type="number"
                          min={0}
                          step={0.1}
                          value={torrentSeedRatio}
                          onChange={event => setTorrentSeedRatio(event.target.value)}
                          dir="ltr"
                          className="app-control w-20 px-2 py-1 text-end font-mono"
                          aria-describedby="torrent-seed-ratio-hint"
                        />
                        <span id="torrent-seed-ratio-hint" className="col-span-2 text-[10px] text-text-muted">
                          {t($ => $.addDownloads.seedRatioHint)}
                        </span>
                      </div>
                    ) : null}
                    <label className="flex items-center gap-2 text-text-primary">
                      <input
                        type="checkbox"
                        checked={torrentUploadLimitEnabled}
                        onChange={event => setTorrentUploadLimitEnabled(event.target.checked)}
                        className="accent-blue-500"
                      />
                      {t($ => $.addDownloads.limitTorrentUpload)}
                    </label>
                    {torrentUploadLimitEnabled ? (
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          min={1}
                          step={128}
                          value={torrentUploadLimit}
                          onChange={event => setTorrentUploadLimit(event.target.value)}
                          dir="ltr"
                          className="app-control w-24 px-2 py-1 text-end font-mono"
                          aria-label={t($ => $.addDownloads.torrentUploadLimit)}
                        />
                        <span className="text-text-muted">KiB/s</span>
                      </div>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => setAdvancedExpanded(expanded => !expanded)}
                      className="add-download-torrent-advanced-toggle flex w-full items-center justify-between gap-3 border-t border-border-modal/50 pt-3 text-start"
                      aria-expanded={advancedExpanded}
                      aria-controls="add-torrent-advanced-options add-transfer-advanced-options"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        {advancedExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <span>{t($ => $.addDownloads.torrentAdvancedOptions)}</span>
                      </span>
                      {!advancedExpanded && hasCustomTorrentOptions && (
                        <span className="shrink-0 text-[10px] font-medium text-blue-400">
                          {t($ => $.addDownloads.torrentAdvancedOptionsCustom)}
                        </span>
                      )}
                    </button>
                    {advancedExpanded && (
                      <div id="add-torrent-advanced-options" className="add-download-torrent-advanced-fields space-y-4">
                        <div className="border-b border-border-modal/50 pb-3">
                          <div className="add-download-advanced-group-title">{t($ => $.properties.torrentWebSeeds)}</div>
                          <p className="mt-1 mb-3 text-[10px] text-text-muted">{t($ => $.properties.torrentWebSeedsHint)}</p>
                          <TorrentWebSeedEditor
                            files={parsedItems[selectedItemIndex!].torrentFiles ?? []}
                            rows={parsedItems[selectedItemIndex!].torrentWebSeedRows ?? []}
                            onChange={rows => setParsedItems(items => items.map((item, index) => index === selectedItemIndex
                              ? { ...item, torrentWebSeedRows: rows }
                              : item
                            ))}
                            idPrefix="add-torrent-web-seed"
                          />
                        </div>
                    <label className="flex items-start gap-2 text-text-primary pt-2 border-t border-border-modal/50">
                      <input
                        type="checkbox"
                        checked={torrentCheckIntegrity}
                        onChange={event => setTorrentCheckIntegrity(event.target.checked)}
                        className="accent-blue-500 mt-0.5"
                      />
                      <span>
                        <span className="block">{t($ => $.addDownloads.torrentVerifyIntegrity)}</span>
                        <span className="block text-[10px] text-text-muted">
                          {t($ => $.addDownloads.torrentVerifyIntegrityHint)}
                        </span>
                      </span>
                    </label>
                    <div className="grid grid-cols-[1fr_auto] gap-2 items-center pt-2 border-t border-border-modal/50">
                      <label htmlFor="torrent-file-allocation" className="text-text-muted">
                        {t($ => $.properties.torrentFileAllocation)}
                      </label>
                      <select
                        id="torrent-file-allocation"
                        value={torrentFileAllocation}
                        onChange={event => setTorrentFileAllocation(event.currentTarget.value as TorrentFileAllocation)}
                        aria-describedby="torrent-file-allocation-hint"
                        className="app-control max-w-56 px-2 py-1 text-xs"
                      >
                        <option value="prealloc">{t($ => $.properties.torrentFileAllocationPrealloc)}</option>
                        <option value="none">{t($ => $.properties.torrentFileAllocationNone)}</option>
                      </select>
                      <p id="torrent-file-allocation-hint" className="col-span-2 text-[10px] text-text-muted">
                        {t($ => $.properties.torrentFileAllocationHint)}
                      </p>
                    </div>
                    <div className="space-y-2 pt-2 border-t border-border-modal/50">
                      <span className="block text-text-muted">{t($ => $.properties.torrentPrioritizePiece)}</span>
                      <label className="flex items-center gap-2 text-text-primary">
                        <input
                          type="checkbox"
                          checked={torrentPreviewHeadEnabled}
                          onChange={event => setTorrentPreviewHeadEnabled(event.target.checked)}
                          className="accent-blue-500"
                        />
                        {t($ => $.properties.torrentPrioritizePieceHead)}
                        <input
                          type="text"
                          value={torrentPreviewHeadSize}
                          onChange={event => setTorrentPreviewHeadSize(event.currentTarget.value)}
                          disabled={!torrentPreviewHeadEnabled}
                          aria-label={t($ => $.properties.torrentPrioritizePieceSize)}
                          className="app-control w-20 px-2 py-1 text-end font-mono disabled:opacity-50"
                        />
                      </label>
                      <label className="flex items-center gap-2 text-text-primary">
                        <input
                          type="checkbox"
                          checked={torrentPreviewTailEnabled}
                          onChange={event => setTorrentPreviewTailEnabled(event.target.checked)}
                          className="accent-blue-500"
                        />
                        {t($ => $.properties.torrentPrioritizePieceTail)}
                        <input
                          type="text"
                          value={torrentPreviewTailSize}
                          onChange={event => setTorrentPreviewTailSize(event.currentTarget.value)}
                          disabled={!torrentPreviewTailEnabled}
                          aria-label={t($ => $.properties.torrentPrioritizePieceSize)}
                          className="app-control w-20 px-2 py-1 text-end font-mono disabled:opacity-50"
                        />
                      </label>
                      <p id="torrent-prioritize-piece-hint" className="text-[10px] text-text-muted">
                        {t($ => $.properties.torrentPrioritizePieceHint)}
                      </p>
                    </div>
                    <div className="grid grid-cols-[1fr_auto] gap-2 items-center pt-2 border-t border-border-modal/50">
                      <label htmlFor="torrent-encryption-policy" className="text-text-muted">
                        {t($ => $.addDownloads.torrentEncryptionPolicy)}
                      </label>
                      <select
                        id="torrent-encryption-policy"
                        value={torrentEncryptionPolicy}
                        onChange={event => setTorrentEncryptionPolicy(event.currentTarget.value as TorrentEncryptionPolicy)}
                        aria-describedby="torrent-encryption-policy-hint"
                        className="app-control max-w-56 px-2 py-1 text-xs"
                      >
                        <option value={TORRENT_ENCRYPTION_POLICY_DISABLED}>
                          {t($ => $.addDownloads.torrentEncryptionDisabled)}
                        </option>
                        <option value={TORRENT_ENCRYPTION_POLICY_REQUIRE_CRYPTO}>
                          {t($ => $.addDownloads.torrentEncryptionRequireCrypto)}
                        </option>
                        <option value={TORRENT_ENCRYPTION_POLICY_FORCE_ENCRYPTION}>
                          {t($ => $.addDownloads.torrentEncryptionForceEncryption)}
                        </option>
                      </select>
                      <p id="torrent-encryption-policy-hint" className="col-span-2 text-[10px] text-text-muted">
                        {t($ => $.addDownloads.torrentEncryptionPolicyHint)}
                      </p>
                    </div>
                    <label className="flex items-start gap-2 text-text-primary pt-2 border-t border-border-modal/50">
                      <input
                        type="checkbox"
                        checked={torrentRemoveUnselectedFile}
                        onChange={event => setTorrentRemoveUnselectedFile(event.target.checked)}
                        disabled={parsedItems.every(item => !hasPartialTorrentSelection(item))}
                        className="accent-red-500 mt-0.5 disabled:opacity-50"
                      />
                      <span>
                        <span className="block">{t($ => $.addDownloads.torrentRemoveUnselectedFile)}</span>
                        <span className="block text-[10px] text-text-muted">
                          {t($ => $.addDownloads.torrentRemoveUnselectedFileHint)}
                        </span>
                      </span>
                    </label>
                    <div className="pt-2 border-t border-border-modal/50">
                      <label htmlFor="torrent-trackers" className="block text-text-muted">
                        {t($ => $.addDownloads.torrentTrackers)}
                      </label>
                      <textarea
                        id="torrent-trackers"
                        rows={3}
                        value={torrentTrackers}
                        onChange={event => setTorrentTrackers(event.currentTarget.value)}
                        dir="ltr"
                        placeholder="https://tracker.example/announce"
                        aria-describedby="torrent-trackers-hint"
                        className="app-control mt-1 min-h-20 w-full resize-y px-2.5 py-1.5 text-xs font-mono"
                      />
                      <p id="torrent-trackers-hint" className="mt-1 text-[10px] text-text-muted">
                        {t($ => $.addDownloads.torrentTrackersHint)}
                      </p>
                    </div>
                    <div className="pt-2 border-t border-border-modal/50">
                      <label htmlFor="torrent-exclude-trackers" className="block text-text-muted">
                        {t($ => $.addDownloads.torrentExcludeTrackers)}
                      </label>
                      <textarea
                        id="torrent-exclude-trackers"
                        rows={3}
                        value={torrentExcludeTrackers}
                        onChange={event => setTorrentExcludeTrackers(event.currentTarget.value)}
                        dir="ltr"
                        placeholder="https://tracker.example/announce or *"
                        aria-describedby="torrent-exclude-trackers-hint"
                        className="app-control mt-1 min-h-20 w-full resize-y px-2.5 py-1.5 text-xs font-mono"
                      />
                      <p id="torrent-exclude-trackers-hint" className="mt-1 text-[10px] text-text-muted">
                        {t($ => $.addDownloads.torrentExcludeTrackersHint)}
                      </p>
                    </div>
                    <div className="grid grid-cols-[1fr_auto] gap-2 items-center pt-2 border-t border-border-modal/50">
                      <label htmlFor="torrent-tracker-connect-timeout" className="text-text-muted">
                        {t($ => $.addDownloads.torrentTrackerConnectTimeout)}
                      </label>
                      <div className="flex items-center gap-1">
                        <input
                          id="torrent-tracker-connect-timeout"
                          type="number"
                          min={1}
                          max={MAX_TORRENT_TRACKER_TIMEOUT}
                          step={1}
                          value={torrentTrackerConnectTimeout}
                          onChange={event => setTorrentTrackerConnectTimeout(event.currentTarget.value)}
                          placeholder="60"
                          dir="ltr"
                          className="app-control w-24 px-2 py-1 text-end font-mono"
                          aria-describedby="torrent-tracker-timing-hint"
                        />
                        <span className="text-[10px] text-text-muted">{t($ => $.addDownloads.seconds)}</span>
                      </div>
                      <label htmlFor="torrent-tracker-timeout" className="text-text-muted">
                        {t($ => $.addDownloads.torrentTrackerTimeout)}
                      </label>
                      <div className="flex items-center gap-1">
                        <input
                          id="torrent-tracker-timeout"
                          type="number"
                          min={1}
                          max={MAX_TORRENT_TRACKER_TIMEOUT}
                          step={1}
                          value={torrentTrackerTimeout}
                          onChange={event => setTorrentTrackerTimeout(event.currentTarget.value)}
                          placeholder="60"
                          dir="ltr"
                          className="app-control w-24 px-2 py-1 text-end font-mono"
                          aria-describedby="torrent-tracker-timing-hint"
                        />
                        <span className="text-[10px] text-text-muted">{t($ => $.addDownloads.seconds)}</span>
                      </div>
                      <label htmlFor="torrent-tracker-interval" className="text-text-muted">
                        {t($ => $.addDownloads.torrentTrackerInterval)}
                      </label>
                      <div className="flex items-center gap-1">
                        <input
                          id="torrent-tracker-interval"
                          type="number"
                          min={0}
                          max={MAX_TORRENT_TRACKER_INTERVAL}
                          step={1}
                          value={torrentTrackerInterval}
                          onChange={event => setTorrentTrackerInterval(event.currentTarget.value)}
                          dir="ltr"
                          className="app-control w-24 px-2 py-1 text-end font-mono"
                          aria-describedby="torrent-tracker-timing-hint"
                        />
                        <span className="text-[10px] text-text-muted">{t($ => $.addDownloads.seconds)}</span>
                      </div>
                      <p id="torrent-tracker-timing-hint" className="col-span-2 text-[10px] text-text-muted">
                        {t($ => $.addDownloads.torrentTrackerTimingHint)}
                      </p>
                    </div>
                    <div className="grid grid-cols-[1fr_auto] gap-2 items-center pt-2 border-t border-border-modal/50">
                      <label htmlFor="torrent-max-peers" className="text-text-muted">
                        {t($ => $.addDownloads.torrentMaxPeers)}
                      </label>
                      <input
                        id="torrent-max-peers"
                        type="number"
                        min={0}
                        max={1000}
                        step={1}
                        value={torrentMaxPeers}
                        onChange={event => setTorrentMaxPeers(event.target.value)}
                        placeholder="55"
                        dir="ltr"
                        className="app-control w-24 px-2 py-1 text-end font-mono"
                        aria-describedby="torrent-peer-options-hint"
                      />
                      <label htmlFor="torrent-peer-speed-limit" className="text-text-muted">
                        {t($ => $.addDownloads.torrentPeerSpeedLimit)}
                      </label>
                      <input
                        id="torrent-peer-speed-limit"
                        type="text"
                        inputMode="decimal"
                        value={torrentPeerSpeedLimit}
                        onChange={event => setTorrentPeerSpeedLimit(event.target.value)}
                        placeholder="50K"
                        dir="ltr"
                        className="app-control w-24 px-2 py-1 text-end font-mono"
                        aria-describedby="torrent-peer-options-hint"
                      />
                      <p id="torrent-peer-options-hint" className="col-span-2 text-[10px] text-text-muted">
                        {t($ => $.addDownloads.torrentPeerOptionsHint)}
                      </p>
                    </div>
                    <div className="grid grid-cols-[1fr_auto] gap-2 items-center pt-2 border-t border-border-modal/50">
                      <label htmlFor="torrent-stop-timeout" className="text-text-muted">
                        {t($ => $.addDownloads.torrentStopTimeout)}
                      </label>
                      <div className="flex items-center gap-1">
                        <input
                          id="torrent-stop-timeout"
                          type="number"
                          min={0}
                          max={MAX_TORRENT_STOP_TIMEOUT}
                          step={1}
                          value={torrentStopTimeout}
                          onChange={event => setTorrentStopTimeout(event.currentTarget.value)}
                          dir="ltr"
                          className="app-control w-24 px-2 py-1 text-end font-mono"
                          aria-describedby="torrent-stop-timeout-hint"
                        />
                        <span className="text-[10px] text-text-muted">{t($ => $.addDownloads.seconds)}</span>
                      </div>
                      <p id="torrent-stop-timeout-hint" className="col-span-2 text-[10px] text-text-muted">
                        {t($ => $.addDownloads.torrentStopTimeoutHint)}
                      </p>
                    </div>
                      </div>
                    )}
                  </div>
                </section>
              )}

              {/* Media Format (Dynamic) */}
              {selectedItemIndex !== null && parsedItems[selectedItemIndex]?.isMedia && (
                <section className="add-download-section add-download-media-section relative overflow-hidden p-4">
                  <div className="absolute top-0 end-0 p-2 opacity-10">
                    <Video size={48} />
                  </div>
                  <div className="add-download-section-title flex items-center gap-2 mb-3 relative z-10">
                    <Video size={16} className="text-purple-500" /> {t($ => $.addDownloads.mediaFormat)}
                    {parsedItems[selectedItemIndex].playlistSourceUrl && (
                      <span className="text-[10px] font-normal text-text-muted">
                        {t($ => $.addDownloads.playlistItem, { index: parsedItems[selectedItemIndex].playlistIndex || '?' })}
                      </span>
                    )}
                  </div>

                  {parsedItems[selectedItemIndex].status === 'loading' ? (
                    <div className="flex flex-col items-center justify-center py-6 gap-3 relative z-10">
                      <RefreshCw size={24} className="animate-spin text-purple-500" />
                      <span className="text-xs text-text-muted font-medium animate-pulse">{t($ => $.addDownloads.fetchingMediaStreams)}</span>
                    </div>
                  ) : parsedItems[selectedItemIndex].formats ? (
                    <div className="space-y-3 relative z-10">
                      <div className="flex flex-col gap-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-[10px] uppercase font-bold tracking-wider text-text-muted">{t($ => $.addDownloads.availableStreams)}</label>
                          {(parsedItems[selectedItemIndex].mediaRawTracks?.length ?? 0) > 0 && (
                            <div className="flex rounded-md border border-border-modal bg-bg-input p-0.5 text-[10px]">
                              <button
                                type="button"
                                onClick={() => {
                                  const targetId = parsedItems[selectedItemIndex].id;
                                  setParsedItems(current => current.map(row => (
                                    row.id === targetId ? { ...row, showAllMediaTracks: false } : row
                                  )));
                                }}
                                className={`rounded px-1.5 py-0.5 transition-colors ${
                                  !parsedItems[selectedItemIndex].showAllMediaTracks
                                    ? 'bg-accent text-accent-foreground font-semibold'
                                    : 'text-text-secondary hover:bg-item-hover'
                                }`}
                              >
                                {t($ => $.addDownloads.streamViewCompact)}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const targetId = parsedItems[selectedItemIndex].id;
                                  setParsedItems(current => current.map(row => (
                                    row.id === targetId ? { ...row, showAllMediaTracks: true } : row
                                  )));
                                }}
                                className={`rounded px-1.5 py-0.5 transition-colors ${
                                  parsedItems[selectedItemIndex].showAllMediaTracks
                                    ? 'bg-accent text-accent-foreground font-semibold'
                                    : 'text-text-secondary hover:bg-item-hover'
                                }`}
                              >
                                {t($ => $.addDownloads.streamViewAllTracks, {
                                  count: parsedItems[selectedItemIndex].mediaRawTracks?.length ?? 0,
                                })}
                              </button>
                            </div>
                          )}
                        </div>
                        {parsedItems[selectedItemIndex].showAllMediaTracks && (parsedItems[selectedItemIndex].mediaRawTracks?.length ?? 0) > 0 ? (
                          <div className="flex flex-col gap-1 max-h-48 overflow-y-auto pe-1" role="radiogroup" aria-label={t($ => $.addDownloads.availableMediaStreams)}>
                            {parsedItems[selectedItemIndex].mediaRawTracks!.map(track => {
                              const currentRow = parsedItems[selectedItemIndex];
                              const currentFmt = currentRow.formats?.[currentRow.selectedFormat ?? 0];
                              const isSelected = currentFmt?.selector === track.formatId || currentFmt?.selector?.startsWith(`${track.formatId}+`);
                              const Icon = track.kind === 'audio' ? Music : Film;
                              const metaParts = [
                                track.ext.toUpperCase(),
                                track.vcodec,
                                track.acodec,
                                track.dynamicRange,
                                track.fps ? `${Math.round(track.fps)}fps` : null,
                                track.tbrKbps ? `${Math.round(track.tbrKbps)}k` : null,
                                track.channels ? `${track.channels}ch` : null,
                                track.language,
                                track.protocol,
                              ].filter(Boolean);
                              const sizeBytes = track.filesize || track.filesizeApprox || 0;
                              const isApprox = !track.filesize && Boolean(track.filesizeApprox);
                              const selectRawTrack = () => {
                                const targetId = currentRow.id;
                                const ext = track.kind === 'audio'
                                  ? (track.ext === 'mp4' ? 'm4a' : track.ext)
                                  : (track.ext === 'webm' ? 'webm' : 'mkv');
                                const selector = track.kind === 'video' ? `${track.formatId}+bestaudio/best` : track.formatId;
                                const customFmt = {
                                  name: `${track.resolution || (track.kind === 'audio' ? 'Audio' : 'Stream')} ${ext.toUpperCase()}`,
                                  quality: track.resolution || (track.kind === 'audio' ? 'Audio only' : 'Video'),
                                  ext,
                                  bytes: sizeBytes,
                                  isApproximate: isApprox,
                                  formatLabel: metaParts.join(' • '),
                                  detail: sizeBytes ? `${isApprox ? '~' : ''}${formatBytes(sizeBytes)}` : t($ => $.addDownloads.unknownSize),
                                  selector,
                                  type: (track.kind === 'audio' ? 'Audio' : 'Video') as 'Audio' | 'Video',
                                };
                                setParsedItems(current => current.map(row => {
                                  if (row.id !== targetId) return row;
                                  const existingFormats = row.formats ?? [];
                                  const existingIdx = existingFormats.findIndex(f => f.selector === customFmt.selector);
                                  const nextFormats = existingIdx >= 0 ? existingFormats : [...existingFormats, customFmt];
                                  const nextIdx = existingIdx >= 0 ? existingIdx : nextFormats.length - 1;
                                  const stem = row.file.replace(/\.[^.]+$/, '');
                                  return {
                                    ...row,
                                    formats: nextFormats,
                                    selectedFormat: nextIdx,
                                    file: canonicalizeDownloadFileName(`${stem}.${customFmt.ext}`),
                                    size: customFmt.bytes ? customFmt.detail : undefined,
                                    sizeBytes: customFmt.bytes || undefined,
                                  };
                                }));
                              };
                              return (
                                <div
                                  key={track.formatId}
                                  onClick={selectRawTrack}
                                  onKeyDown={(event) => {
                                    if (event.key === 'Enter' || event.key === ' ') {
                                      event.preventDefault();
                                      selectRawTrack();
                                    }
                                  }}
                                  role="radio"
                                  aria-checked={isSelected}
                                  tabIndex={0}
                                  className={`add-download-format-row flex items-center justify-between px-3 py-1.5 cursor-pointer text-xs border ${
                                    isSelected ? 'is-selected text-purple-600 dark:text-purple-400 font-semibold' : 'text-text-secondary'
                                  }`}
                                >
                                  <div className="flex items-center gap-2 min-w-0">
                                    <Icon size={13} className={isSelected ? 'text-purple-500' : 'text-text-muted'} />
                                    <div className="flex flex-col min-w-0">
                                      <span className="truncate font-mono text-[11px]">
                                        {track.resolution || (track.kind === 'audio' ? t($ => $.addDownloads.audio) : track.formatId)} [{track.formatId}]
                                        {track.hasDrm ? ` 🔒` : ''}
                                      </span>
                                      <span className="text-[10px] font-normal text-text-muted truncate">{metaParts.join(' • ')}</span>
                                    </div>
                                  </div>
                                  <span className="font-mono text-[10px] opacity-80 shrink-0">
                                    {sizeBytes ? `${isApprox ? '~' : ''}${formatBytes(sizeBytes)}` : '-'}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                        <div className="flex flex-col gap-1 max-h-48 overflow-y-auto pe-1" role="radiogroup" aria-label={t($ => $.addDownloads.availableMediaStreams)}>
                          {parsedItems[selectedItemIndex].formats!.map((f, idx) => {
                          const isSelected = parsedItems[selectedItemIndex].selectedFormat === idx;
                          const Icon = f.type === 'Audio' ? Music : Film;
                          return (
                            <div
                              key={idx}
                              onClick={() => selectMediaFormat(idx)}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault();
                                  selectMediaFormat(idx);
                                }
                              }}
                              role="radio"
                              aria-checked={isSelected}
                              tabIndex={0}
                              className={`add-download-format-row flex items-center justify-between px-3 py-2 cursor-pointer text-xs border ${
                                isSelected ? 'is-selected text-purple-600 dark:text-purple-400 font-semibold' : 'text-text-secondary'
                              }`}
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <Icon size={14} className={isSelected ? 'text-purple-500' : 'text-text-muted'} />
                                <div className="flex flex-col min-w-0">
                                  <span className="truncate">{f.name}</span>
                                  <span className="text-[10px] font-normal text-text-muted truncate">{f.formatLabel}</span>
                                </div>
                              </div>
                              <span className="font-mono text-[11px] opacity-80 shrink-0">{f.detail}</span>
                            </div>
                          );
                        })}
                      </div>
                        )}
                    </div>
                    <MediaOptionsPanel
                      key={`${parsedItems[selectedItemIndex].id}:${parsedItems[selectedItemIndex].generation}`}
                      options={parsedItems[selectedItemIndex].mediaOptions ?? createEmptyMediaOptions()}
                      subtitles={parsedItems[selectedItemIndex].mediaSubtitles}
                      audioTracks={parsedItems[selectedItemIndex].mediaAudioTracks}
                      dashPeriods={parsedItems[selectedItemIndex].mediaDashPeriods}
                      isLive={parsedItems[selectedItemIndex].mediaIsLive}
                      liveStatus={parsedItems[selectedItemIndex].mediaLiveStatus}
                      hasEncryptedFormats={parsedItems[selectedItemIndex].mediaHasEncryptedFormats}
                      streamProtocol={parsedItems[selectedItemIndex].mediaStreamProtocol}
                      decryptionConfig={parsedItems[selectedItemIndex].mediaDecryptionConfig}
                      isAudioOnly={
                        (parsedItems[selectedItemIndex].formats?.[parsedItems[selectedItemIndex].selectedFormat ?? 0]?.type ?? '') === 'Audio'
                      }
                      onChange={nextOptions => {
                        const targetId = parsedItems[selectedItemIndex].id;
                        setParsedItems(current => current.map(row => (
                          row.id === targetId ? { ...row, mediaOptions: nextOptions } : row
                        )));
                      }}
                      onDecryptionChange={nextDecryption => {
                        const targetId = parsedItems[selectedItemIndex].id;
                        setParsedItems(current => current.map(row => (
                          row.id === targetId ? { ...row, mediaDecryptionConfig: nextDecryption } : row
                        )));
                      }}
                    />
                    </div>
                  ) : (
                    <div className="flex flex-col items-center justify-center py-4 gap-3 relative z-10 text-center">
                      <span className="text-xs text-red-400 font-medium">
                        {parsedItems[selectedItemIndex].metadataBlockedReason === 'cookie-permission'
                          ? mediaMetadataErrorLabel('cookie-permission')
                          : t($ => $.addDownloads.metadataUnavailable)}
                      </span>
                      {parsedItems[selectedItemIndex].metadataBlockedReason === 'cookie-permission'
                        && platformOs === 'macos' && (
                        <button
                          type="button"
                          className="app-button px-3 py-1.5 text-xs"
                          onClick={() => void handleOpenBrowserCookieAccessSettings()}
                        >
                          <Shield size={13} aria-hidden="true" /> {t($ => $.addDownloads.openPrivacySettings)}
                        </button>
                      )}
                    </div>
                  )}

                  {selectedPlaylistSourceUrl && selectedPlaylistReadyRows.length > 0 ? (
                    <div className="add-download-playlist-quality relative z-10">
                      <button
                        type="button"
                        className="add-download-playlist-quality-toggle"
                        aria-expanded={playlistQualityExpanded}
                        onClick={() => setPlaylistQualityExpanded(expanded => !expanded)}
                      >
                        <span className="min-w-0 text-start">
                          <span className="block text-xs font-semibold text-text-primary">
                            {t($ => $.addDownloads.playlistQuality)}
                          </span>
                          <span className="mt-0.5 block text-[10px] text-text-muted">
                            {t($ => $.addDownloads.playlistQualitySelected, {
                              selected: selectedPlaylistRows.length,
                              total: parsedItems.filter(item => item.playlistSourceUrl === selectedPlaylistSourceUrl).length
                            })}
                          </span>
                        </span>
                        {playlistQualityExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                      </button>

                      {playlistQualityExpanded ? (
                        hasPlaylistFormatOptions ? (
                          <>
                            {playlistVideoFormatOptions.length > 0 && playlistAudioFormatOptions.length > 0 ? (
                              <div className="add-download-playlist-media-type" role="tablist" aria-label={t($ => $.addDownloads.mediaFormat)}>
                                <button
                                  type="button"
                                  role="tab"
                                  aria-selected={selectedPlaylistMediaType === 'Video'}
                                  onClick={() => selectedPlaylistSourceUrl && setPlaylistMediaTypeSelections(current => ({
                                    ...current,
                                    [selectedPlaylistSourceUrl]: 'Video'
                                  }))}
                                  className={`add-download-playlist-media-type-option ${selectedPlaylistMediaType === 'Video' ? 'is-selected' : ''}`}
                                >
                                  <Film size={13} /> {t($ => $.addDownloads.video)}
                                </button>
                                <button
                                  type="button"
                                  role="tab"
                                  aria-selected={selectedPlaylistMediaType === 'Audio'}
                                  onClick={() => selectedPlaylistSourceUrl && setPlaylistMediaTypeSelections(current => ({
                                    ...current,
                                    [selectedPlaylistSourceUrl]: 'Audio'
                                  }))}
                                  className={`add-download-playlist-media-type-option ${selectedPlaylistMediaType === 'Audio' ? 'is-selected' : ''}`}
                                >
                                  <Music size={13} /> {t($ => $.addDownloads.audio)}
                                </button>
                              </div>
                            ) : null}

                            <div className="add-download-playlist-quality-options mt-2">
                              <div className="add-download-playlist-quality-column">
                                <div className="add-download-playlist-quality-label">{t($ => $.addDownloads.quality)}</div>
                                {playlistQualityOptions.length > 0 ? (
                                  <div className="add-download-playlist-quality-list" role="radiogroup" aria-label={t($ => $.addDownloads.quality)}>
                                    {playlistQualityOptions.map(quality => {
                                      const isApplied = appliedPlaylistSelection?.mediaType === selectedPlaylistMediaType
                                        && appliedPlaylistSelection.format === selectedPlaylistFormat
                                        && appliedPlaylistSelection.quality === quality;
                                      return (
                                        <button
                                          key={quality}
                                          type="button"
                                          role="radio"
                                          aria-checked={isApplied}
                                          onClick={() => applyPlaylistMediaQuality(quality)}
                                          className={`add-download-quality-option ${isApplied ? 'is-selected' : ''}`}
                                        >
                                          <span className="add-download-quality-option-radio" aria-hidden="true" />
                                          <span className="flex-1 text-start">{quality}</span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                ) : (
                                  <span className="text-[10px] text-text-muted">
                                    {t($ => $.addDownloads.noCommonQuality)}
                                  </span>
                                )}
                              </div>

                              {playlistFormatOptions.length > 0 ? (
                                <div className="add-download-playlist-quality-column">
                                  <div className="add-download-playlist-quality-label">{t($ => $.addDownloads.format)}</div>
                                  <div className="add-download-playlist-quality-list" role="radiogroup" aria-label={t($ => $.addDownloads.format)}>
                                    {playlistFormatOptions.map(format => {
                                      const isApplied = appliedPlaylistFormat === format;
                                      return (
                                        <button
                                          key={format}
                                          type="button"
                                          role="radio"
                                          aria-checked={isApplied}
                                          onClick={() => applyPlaylistMediaFormat(format)}
                                          className={`add-download-quality-option ${isApplied ? 'is-selected' : ''}`}
                                        >
                                          <span className="add-download-quality-option-radio" aria-hidden="true" />
                                          <span className="flex-1 text-start font-mono">{format}</span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>
                              ) : null}
                            </div>
                          </>
                        ) : (
                          <div className="px-3 py-2 text-[10px] text-text-muted">
                            {t($ => $.addDownloads.noCommonFormat)}
                          </div>
                        )
                      ) : null}
                    </div>
                  ) : null}
                </section>
              )}

              {/* Save Location */}
              <section className="add-download-section">
                <div className="add-download-section-title flex items-center gap-2 mb-3">
                  <FolderPlus size={16} className="text-blue-500" /> {t($ => $.addDownloads.saveLocation)}
                </div>
                <div className="mb-3 flex flex-wrap items-end gap-2">
                  <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs">
                    {t($ => $.addDownloads.downloadGroup)}
                    <select
                      value={groupChoice}
                      disabled={isSubmitting}
                      onChange={event => setGroupChoice(event.target.value)}
                      className="add-download-control px-2 py-1.5"
                    >
                      <option value="">{t($ => $.addDownloads.noDownloadGroup)}</option>
                      <option value="new">{t($ => $.addDownloads.newDownloadGroup)}</option>
                      {groupOptions.map(option => <option key={option.id} value={option.value}>{option.label}</option>)}
                    </select>
                  </label>
                  {groupChoice === 'new' && (
                    <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs">
                      {t($ => $.addDownloads.downloadGroupName)}
                      <input
                        value={groupName}
                        disabled={isSubmitting}
                        onChange={event => setGroupName(event.target.value)}
                        className="add-download-control px-2 py-1.5"
                      />
                    </label>
                  )}
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    readOnly
                    value={selectedGroup?.destination ?? saveLocation}
                    className="add-download-control flex-1 px-3 py-1.5 text-xs text-text-muted font-mono"
                    aria-label={t($ => $.addDownloads.saveLocation)}
                  />
                  <button
                    type="button"
                    onClick={handleBrowse}
                    disabled={isSubmitting || Boolean(selectedGroup)}
                    className="add-download-button add-download-button-secondary px-3 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {t($ => $.addDownloads.browse)}
                  </button>
                </div>
                {!groupChoice && !isSaveLocationManual && parsedItems.length === 1 && categorySubfoldersEnabled && (() => {
                  const first = parsedItems[0];
                  if (!first || (first.status !== 'ready' && first.status !== 'metadata-error')) return null;
                  const effectiveFile = first.isMedia
                    ? mediaFileNameForSelectedFormat(first.file, first)
                    : canonicalizeDownloadFileName(first.file);
                  const matchedId = categoryForFileName(
                    effectiveFile,
                    first.isTorrent === true,
                    downloadCategories
                  );
                  const { icon: CategoryIcon, color } = getCategoryVisual(
                    matchedId,
                    downloadCategories
                  );
                  const label = getCategoryDisplayName(
                    matchedId,
                    downloadCategories,
                    t
                  );
                  return (
                    <div className="mt-2 inline-flex items-center gap-1.5 text-[11px] text-text-muted">
                      <span className={`category-rule-icon-badge category-rule-icon-badge--sm ${color.badgeClass}`}>
                        <CategoryIcon size={11} aria-hidden="true" />
                      </span>
                      <span>{t($ => $.settings.locations.testFilenameMatch, { category: label })}</span>
                    </div>
                  );
                })()}
                {groupChoice === 'new' && newGroupDestination && (
                  <p className="mt-2 break-all text-xs text-text-muted">
                    {t($ => $.addDownloads.groupDestination)} · <span className="font-mono">{newGroupDestination}</span>
                  </p>
                )}
                {!groupChoice && parsedItems.length > 1 && (
                  <div className="mt-3">
                    <label className="flex items-center gap-2 text-xs text-text-secondary font-medium cursor-pointer">
                      <input
                        type="checkbox"
                        checked={saveInDedicatedFolder}
                        onChange={event => {
                          const enabled = event.target.checked;
                          if (enabled && !sanitizeBatchFolderName(dedicatedFolderName)) {
                            dedicatedFolderNameEditedRef.current = false;
                            setDedicatedFolderName(deriveBatchFolderName(
                              pendingAddBatchName,
                              pendingAddReferer,
                              new Date(),
                              parsedItems.map(item => item.file)
                            ));
                          }
                          setSaveInDedicatedFolder(enabled);
                        }}
                        className="add-download-checkbox"
                      />
                      {t($ => $.addDownloads.dedicatedFolder)}
                    </label>
                    {saveInDedicatedFolder && (
                      <>
                        <div className="flex gap-2 mt-2">
                          <input
                            type="text"
                            value={dedicatedFolderName}
                            onChange={event => {
                              dedicatedFolderNameEditedRef.current = true;
                              setDedicatedFolderName(event.target.value);
                            }}
                            placeholder={t($ => $.addDownloads.dedicatedFolderName)}
                            aria-label={t($ => $.addDownloads.dedicatedFolderName)}
                            className="add-download-control flex-1 px-3 py-1.5 text-xs"
                            disabled={isSubmitting}
                          />
                          <button
                            type="button"
                            onClick={commitDedicatedFolderName}
                            disabled={isSubmitting}
                            className="add-download-button add-download-button-secondary px-2.5 disabled:opacity-50 disabled:cursor-not-allowed"
                            aria-label={t($ => $.addDownloads.saveFolderName)}
                            title={t($ => $.addDownloads.saveFolderName)}
                          >
                            <Save size={14} />
                          </button>
                        </div>
                        <p className="mt-2 text-[11px] text-text-muted">
                          {t(isSaveLocationManual
                            ? $ => $.addDownloads.dedicatedFolderManualDescription
                            : $ => $.addDownloads.dedicatedFolderDescription)}
                        </p>
                      </>
                    )}
                  </div>
                )}
                {!groupChoice && parsedItems.length > 1 && !isSaveLocationManual && (
                  <p className="mt-2 text-[11px] text-text-muted">
                    {t($ => $.addDownloads.categoryFolders)}
                  </p>
                )}
                {!groupChoice && isSaveLocationManual && (parsedItems.length <= 1 || !saveInDedicatedFolder) && (
                  <p className="mt-2 text-[11px] text-text-muted">
                    {t($ => $.addDownloads.sharedFolder)}
                  </p>
                )}
              </section>

              {/* Transfer Settings */}
              <section className="add-download-section">
                <div className="add-download-section-title flex items-center gap-2 mb-3">
                  <Settings size={16} className="text-blue-500" /> {t($ => $.addDownloads.transferSettings)}
                </div>
                  <div className="flex flex-col gap-3">
                    {!(selectedItemIndex !== null && parsedItems[selectedItemIndex]?.isTorrent) && (
                      <div className="flex items-center justify-between">
                        <label className="text-xs text-text-secondary font-medium">{t($ => $.addDownloads.connectionsPerFile)}</label>
                        <div className="flex items-center gap-2">
                          <input type="range" min="1" max="16" value={connections} onChange={e=>setConnections(Number(e.target.value))} className="add-download-range w-24 accent-blue-500 cursor-pointer" aria-label={t($ => $.addDownloads.connectionsPerFileAria)} />
                          <span className="add-download-value text-xs text-text-primary font-mono w-6 text-center">{connections}</span>
                        </div>
                      </div>
                    )}

                  <div className="flex items-center justify-between">
                    <label className="flex items-center gap-2 text-xs text-text-secondary font-medium cursor-pointer">
                      <input type="checkbox" checked={speedLimitEnabled} onChange={e=>setSpeedLimitEnabled(e.target.checked)} className="add-download-checkbox" />
                      {t($ => $.addDownloads.limitSpeedPerFile)}
                    </label>
                    {speedLimitEnabled && (
                      <div className="flex items-center gap-1.5">
                        <input type="number" value={speedLimit} onChange={e=>setSpeedLimit(e.target.value)} className="add-download-control w-16 px-2 py-1 text-xs font-mono" aria-label={t($ => $.addDownloads.speedLimitPerFileAria)} />
                        <span className="text-[10px] text-text-muted">KiB/s</span>
                      </div>
                    )}
                  </div>
                </div>
              </section>

              {/* Authorization */}
              <section className="add-download-section">
                <div className="add-download-section-title flex items-center gap-2 mb-3">
                  <Shield size={16} className="text-blue-500" /> {t($ => $.addDownloads.authorization)}
                </div>
                <label className="flex items-center gap-2 text-xs text-text-secondary font-medium cursor-pointer mb-3">
                  <input type="checkbox" checked={useAuth} onChange={e=>setUseAuth(e.target.checked)} className="add-download-checkbox" />
                  {t($ => $.addDownloads.useAuthorization)}
                </label>

                {useAuth && (
                  <div className="add-download-nested-fields space-y-2.5">
                    <input type="text" value={username} onChange={e=>setUsername(e.target.value)} placeholder={t($ => $.addDownloads.username)} className="add-download-control w-full px-3 py-1.5 text-xs" />
                    <input type="password" value={password} onChange={e=>setPassword(e.target.value)} placeholder={t($ => $.addDownloads.password)} className="add-download-control w-full px-3 py-1.5 text-xs" />
                  </div>
                )}
              </section>

              {/* Advanced */}
              {(!selectedItemIsTorrent || advancedExpanded) && (
                <section className="add-download-section add-download-advanced">
                  {selectedItemIsTorrent ? (
                    <div className="add-download-section-title flex items-center gap-2 mb-3">
                      <Settings size={16} className="text-blue-500" /> {t($ => $.addDownloads.advancedTransfer)}
                    </div>
                  ) : (
                    <button
                      onClick={() => setAdvancedExpanded(!advancedExpanded)}
                      className="add-download-advanced-toggle flex items-center gap-2 text-sm font-semibold text-text-primary w-full"
                      aria-expanded={advancedExpanded}
                      aria-controls="add-transfer-advanced-options"
                    >
                      {advancedExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                      {t($ => $.addDownloads.advancedTransfer)}
                      {!advancedExpanded && configuredMirrorCount > 0 && (
                        <span className="ml-auto text-[11px] font-normal text-text-muted">
                          {t($ => $.addDownloads.mirrors)}: {configuredMirrorCount}
                        </span>
                      )}
                    </button>
                  )}

                  {advancedExpanded && (
                    <div id="add-transfer-advanced-options" className="add-download-advanced-fields mt-4 space-y-4">
                    <label className="flex items-center gap-2 text-xs text-text-secondary font-medium cursor-pointer">
                      <input type="checkbox" checked={checksumEnabled} onChange={e=>setChecksumEnabled(e.target.checked)} className="add-download-checkbox" />
                      {t($ => $.addDownloads.verifyChecksum)}
                    </label>

                    {checksumEnabled && (
                      <div className="flex gap-2">
                        <select value={checksumAlgo} onChange={e=>setChecksumAlgo(e.target.value)} className="add-download-control add-download-select w-24 px-2 text-xs" aria-label={t($ => $.addDownloads.checksumAlgorithm)}>
                          <option>MD5</option><option>SHA-1</option><option>SHA-256</option>
                        </select>
                        <input type="text" value={checksumValue} onChange={e=>setChecksumValue(e.target.value)} placeholder={t($ => $.addDownloads.expectedDigest)} className="add-download-control flex-1 px-3 py-1.5 text-xs font-mono" />
                      </div>
                    )}

                    {hasSftpRows && (
                      <div>
                        <label className="block text-[10px] uppercase font-bold tracking-wider text-text-muted mb-1">
                          {t($ => $.addDownloads.sftpHostKeyMd)}
                        </label>
                        <input
                          type="text"
                          value={sftpHostKeyMd}
                          onChange={event => setSftpHostKeyMd(event.target.value)}
                          placeholder={t($ => $.addDownloads.sftpHostKeyMdHint)}
                          className="add-download-control w-full px-3 py-1.5 text-xs font-mono"
                          autoComplete="off"
                        />
                        <p className="mt-1 text-[11px] text-text-muted">{t($ => $.addDownloads.sftpHostKeyMdDescription)}</p>
                      </div>
                    )}

                    <div>
                      <label className="block text-[10px] uppercase font-bold tracking-wider text-text-muted mb-1">{t($ => $.addDownloads.headers)}</label>
                      <textarea
                        value={headers}
                        onChange={e => {
                          headersManuallyEditedRef.current = true;
                          headersEditedAtVersionRef.current = pendingAddRequestVersion;
                          setHeaders(e.target.value);
                        }}
                        className="add-download-control w-full h-12 px-3 py-1.5 text-xs font-mono resize-none"
                        aria-label={t($ => $.addDownloads.requestHeaders)}
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase font-bold tracking-wider text-text-muted mb-1">{t($ => $.addDownloads.cookies)}</label>
                      <input
                        type="password"
                        value={cookies}
                        onChange={e => {
                          cookiesManuallyEditedRef.current = true;
                          cookiesEditedAtVersionRef.current = pendingAddRequestVersion;
                          setCookies(e.target.value);
                        }}
                        placeholder={t($ => $.addDownloads.cookiePlaceholder)}
                        autoComplete="off"
                        className="add-download-control w-full px-3 py-1.5 text-xs font-mono"
                        aria-label={t($ => $.addDownloads.cookies)}
                      />
                    </div>
                    {mirrorTarget && (
                      <div>
                        <label className="block text-[10px] uppercase font-bold tracking-wider text-text-muted mb-1">{t($ => $.addDownloads.mirrors)}</label>
                        <textarea
                          value={mirrors}
                          onChange={e => setMirrorDraft({ sourceUrl: mirrorTarget.sourceUrl, text: e.target.value })}
                          placeholder={t($ => $.addDownloads.mirrorsPlaceholder)}
                          className="add-download-control w-full h-12 px-3 py-1.5 text-xs font-mono resize-none"
                          aria-label={t($ => $.addDownloads.mirrors)}
                          aria-invalid={Boolean(mirrorsValidationError)}
                          aria-describedby={mirrorsValidationError ? 'add-mirrors-error' : 'add-mirrors-description'}
                        />
                        <p id="add-mirrors-description" className="mt-1 text-[11px] text-text-muted">{t($ => $.addDownloads.mirrorsDescription)}</p>
                        {mirrorsValidationError && (
                          <p id="add-mirrors-error" className="mt-1 text-[11px] text-red-400">{mirrorsValidationError}</p>
                        )}
                      </div>
                    )}
                    </div>
                  )}
                </section>
              )}

            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="add-download-footer p-4 flex items-center shrink-0">
          <div className="text-[11px] text-text-muted font-medium flex-1">
            {metadataSummary}
          </div>
          <div className="flex gap-2.5">
            <button onClick={closeModalFromDismissAction} disabled={isSubmitting || showKeychainModal} className="add-download-button add-download-button-secondary px-4 text-xs">
              {t($ => $.addDownloads.cancel)}
            </button>
            <div ref={actionMenuRef} className="relative flex gap-2.5">
              <button
                onClick={() => handleAction({ type: 'start-now' })}
                disabled={!canSubmit || isSubmitting}
                className="add-download-button add-download-button-primary px-5 text-xs"
              >
                <Play size={12} fill="currentColor" /> {t($ => $.addDownloads.startDownloads)}
              </button>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setIsQueueMenuOpen(open => !open)}
                  disabled={!canSubmit || isSubmitting}
                  className="add-download-button add-download-button-secondary px-4 text-xs"
                  aria-label={t($ => $.addDownloads.addToQueue)}
                  aria-haspopup="menu"
                  aria-expanded={isQueueMenuOpen}
                >
                  {t($ => $.addDownloads.addToQueue)} <ChevronDown size={14} className="ms-1" />
                </button>
                {isQueueMenuOpen && (
                  <div
                    role="menu"
                    className="add-download-queue-menu app-modal absolute bottom-full z-[70] mb-2 min-w-[200px] overflow-visible py-1.5 text-xs"
                  >
                    {queues.map(queue => (
                      <button
                        key={queue.id}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setIsQueueMenuOpen(false);
                          void handleAction({ type: 'add-to-queue', queueId: queue.id });
                        }}
                        className="flex w-full items-center gap-2 px-3 py-2 text-start hover:bg-item-hover"
                      >
                        <span className="truncate">{queue.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

      </div>
    </div>
    </>
  );
};
