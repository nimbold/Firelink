import type { DownloadItem } from '../bindings/DownloadItem';
import type { DownloadTargetInfo } from '../bindings/DownloadTargetInfo';
import type { ExtensionCookieScope } from '../bindings/ExtensionCookieScope';
import type { MetadataResponse } from '../bindings/MetadataResponse';
import type { TorrentMetadata } from '../bindings/TorrentMetadata';
import type { DownloadDraft, ExtensionDownloadRequest } from '../store/useDownloadStore';
import type { SettingsState } from '../store/useSettingsStore';
import {
  durableDownloadUrl,
  isMagnetUrl,
  isRemoteTorrentUrl
} from './addDownloadMetadata';
import {
  downloadLocationEquals,
  expandTilde,
  resolveCategoryDestination,
  resolveDownloadFilePath,
  resolveInitialAddWindowLocation
} from './downloadLocations';
import {
  canonicalizeDownloadFileName,
  categoryForFileName,
  downloadFileNameWithSuffix,
  fileNameFromUrl,
  isDirectMediaManifestUrl,
  isMediaUrl
} from './downloads';
import { extractMagnetInfoHash } from './url';

export const AUTO_START_METADATA_TIMEOUT_MS = 5_000;
export const AUTO_START_TORRENT_INSPECT_TIMEOUT_MS = 8_000;

const ALLOWED_AUTO_START_SCHEMES = new Set(['http:', 'https:', 'ftp:', 'magnet:']);

export type AutoStartEligibilitySettings = Pick<
  SettingsState,
  'autoStartDownloads' | 'askWhereToSaveEachFile'
>;

export type AutoStartFallbackReason =
  | 'ineligible'
  | 'keychain-required'
  | 'proxy-error'
  | 'ssrf-blocked'
  | 'torrent-inspect-failed'
  | 'active-duplicate'
  | 'destination-check-failed'
  | 'add-failed';

export type AutoStartOutcome =
  | { outcome: 'started'; id: string; fileName: string }
  | { outcome: 'persisted-not-started'; id: string; fileName: string }
  | { outcome: 'shutdown-aborted' }
  | { outcome: 'fallback'; reason: AutoStartFallbackReason };

export interface AutoStartDependencies {
  getSettings: () => SettingsState;
  getDownloads: () => DownloadItem[];
  isShuttingDown?: () => boolean;
  getPlatformOs: () => Promise<string>;
  getProxyArgs: (settings: SettingsState, targetUrl?: string) => Promise<string | null>;
  getSiteLogin: (url: string, settings: SettingsState) => { id: string; username: string } | null;
  getKeychainPassword: (id: string) => Promise<string | null>;
  fetchMetadata: (args: {
    url: string;
    userAgent: string | null;
    username: string | null;
    password: string | null;
    headers: string | null;
    cookies: string | null;
    cookieScopes: ExtensionCookieScope[] | null;
    proxy: string | null;
    deferCookies: boolean;
  }) => Promise<MetadataResponse>;
  inspectTorrent: (args: {
    source: string;
    id: string;
    cache: boolean;
    proxy?: string;
    headers?: string;
    cookies?: string;
    cookieScopes?: ExtensionCookieScope[];
    torrent: boolean;
  }) => Promise<TorrentMetadata>;
  copyTorrentMetadata: (args: {
    sourceId: string;
    targetId: string;
    expectedInfoHash?: string;
  }) => Promise<string>;
  removeTorrentMetadata: (id: string) => Promise<void>;
  inspectDownloadTarget: (path: string) => Promise<DownloadTargetInfo>;
  addDownload: (draft: DownloadDraft) => Promise<boolean>;
  createId?: () => string;
  metadataTimeoutMs?: number;
  torrentInspectTimeoutMs?: number;
}

const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.max(0, Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
};

const isLocalTorrentPath = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'file:') {
      return parsed.pathname.toLowerCase().endsWith('.torrent');
    }
  } catch {
    // Native Windows paths are not URLs.
  }
  return value.toLowerCase().endsWith('.torrent')
    && (value.startsWith('/') || /^[a-z]:[\\/]/i.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value));
};

const normalizeComparableUrl = (rawUrl: string): string => {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('/') || /^[a-z]:[\\/]/i.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed)) {
    return trimmed;
  }
  try {
    return new URL(trimmed).href;
  } catch {
    return trimmed;
  }
};

const cookieScopeForUrl = (
  cookieScopes: ExtensionCookieScope[] | null | undefined,
  targetUrl: string
): string => {
  if (!cookieScopes?.length) return '';
  try {
    const target = new URL(targetUrl);
    const scopes = cookieScopes.flatMap(scope => {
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

const isGoogleAuthenticatedCaptureUrl = (rawUrl: string): boolean => {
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

const buildRequestHeaders = (request: ExtensionDownloadRequest): string => {
  const referer = request.referer?.trim();
  return [
    referer ? `Referer: ${referer.replace(/[\r\n]/g, '')}` : '',
    request.headers?.trim() || ''
  ].filter(Boolean).join('\n');
};

const isTorrentCapture = (request: ExtensionDownloadRequest, url: string): boolean =>
  request.torrent === true
  || Boolean(request.torrent_path)
  || isMagnetUrl(url)
  || isRemoteTorrentUrl(url)
  || isLocalTorrentPath(url);

const isSupportedAutoStartUrl = (request: ExtensionDownloadRequest, url: string): boolean => {
  if (request.torrent_path || isLocalTorrentPath(url)) return true;
  try {
    const parsed = new URL(url);
    return ALLOWED_AUTO_START_SCHEMES.has(parsed.protocol);
  } catch {
    return false;
  }
};

/**
 * Determines whether an incoming browser extension handoff is eligible to
 * start immediately without opening the Add Downloads confirmation dialog.
 */
export const isEligibleForAutoStart = (
  request: ExtensionDownloadRequest,
  settings: AutoStartEligibilitySettings
): boolean => {
  if (!settings.autoStartDownloads || settings.askWhereToSaveEachFile) return false;
  if (request.silent !== true) return false;
  if (request.media === true || request.batch === true || request.nzb === true) return false;
  if (request.filename?.trim().toLowerCase().endsWith('.nzb')) return false;

  const urls = [...new Set(request.urls.map(url => url.trim()).filter(Boolean))];
  if (urls.length !== 1) return false;

  const [url] = urls;
  if (url.toLowerCase().split(/[?#]/)[0].endsWith('.nzb')) return false;
  if (!isSupportedAutoStartUrl(request, url)) return false;

  if (!isTorrentCapture(request, url) && (isMediaUrl(url) || isDirectMediaManifestUrl(url))) {
    return false;
  }

  return true;
};

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      })
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
};

const hasActiveDuplicate = (
  downloads: DownloadItem[],
  downloadUrl: string,
  infoHash?: string
): boolean => {
  const normalizedIncomingUrl = normalizeComparableUrl(downloadUrl);
  const normalizedIncomingHash = infoHash?.trim().toLowerCase();
  return downloads.some(download => {
    if (download.status === 'failed') return false;
    // Completed torrents still own their destination folder/file and cannot be
    // auto-renamed like single HTTP files, so fall back to the Add Modal for
    // explicit duplicate resolution instead of failing silently at enqueue.
    if (normalizedIncomingHash && download.isTorrent === true) {
      const existingHash = download.torrentInfoHash?.trim().toLowerCase()
        || extractMagnetInfoHash(download.url);
      if (existingHash && existingHash === normalizedIncomingHash) return true;
    }
    if (download.status === 'completed') return false;
    if (normalizeComparableUrl(download.url) === normalizedIncomingUrl) return true;
    return false;
  });
};

export const findUniqueAutoStartFileName = async (params: {
  fileName: string;
  destination: string;
  downloads: DownloadItem[];
  settings: SettingsState;
  platformOs: string;
  inspectDownloadTarget: (path: string) => Promise<DownloadTargetInfo>;
}): Promise<{ ok: true; fileName: string } | { ok: false }> => {
  const {
    fileName,
    destination,
    downloads,
    settings,
    platformOs,
    inspectDownloadTarget
  } = params;
  const canonicalBase = canonicalizeDownloadFileName(fileName);

  const existingTargets = await Promise.all(
    downloads
      .filter(download => download.status !== 'failed')
      .map(async download => ({
        destination: download.destination
          ? await expandTilde(download.destination)
          : await resolveCategoryDestination(settings, download.category),
        fileName: download.fileName
      }))
  );

  const isTaken = async (candidate: string): Promise<boolean> => {
    const storeHas = existingTargets.some(target =>
      downloadLocationEquals(target.destination, target.fileName, destination, candidate, platformOs)
    );
    if (storeHas) return true;

    const fullPath = await resolveDownloadFilePath(destination, candidate);
    const targetInfo = await inspectDownloadTarget(fullPath);
    return targetInfo.kind !== 'missing' || Boolean(targetInfo.ownedBy);
  };

  try {
    if (!(await isTaken(canonicalBase))) {
      return { ok: true, fileName: canonicalBase };
    }

    for (let count = 1; count < 1000; count += 1) {
      const candidate = downloadFileNameWithSuffix(
        canonicalBase,
        ` (${count})`,
        settings.downloadCategories
      );
      if (!(await isTaken(candidate))) {
        return { ok: true, fileName: candidate };
      }
    }
    return { ok: false };
  } catch (error) {
    console.error('Auto-start destination inspection failed:', error);
    return { ok: false };
  }
};

export const executeAutoStartExtensionDownload = async (
  request: ExtensionDownloadRequest,
  deps: AutoStartDependencies
): Promise<AutoStartOutcome> => {
  const initialSettings = deps.getSettings();
  if (deps.isShuttingDown?.()) {
    return { outcome: 'shutdown-aborted' };
  }
  if (!isEligibleForAutoStart(request, initialSettings)) {
    return { outcome: 'fallback', reason: 'ineligible' };
  }

  const urls = [...new Set(request.urls.map(url => url.trim()).filter(Boolean))];
  const sourceUrl = urls[0];
  const isTorrent = isTorrentCapture(request, sourceUrl);
  const headers = buildRequestHeaders(request);
  const cookies = cookieScopeForUrl(request.cookie_scopes, sourceUrl) || request.cookies?.trim() || '';
  const id = deps.createId ? deps.createId() : crypto.randomUUID();

  let downloadUrl = durableDownloadUrl(sourceUrl);
  let fileName = canonicalizeDownloadFileName(
    request.filename?.trim() || fileNameFromUrl(sourceUrl)
  );
  let size: string | undefined;
  let sizeBytes: number | undefined;
  let resumable: boolean | undefined;
  let torrentPath: string | undefined;
  let torrentInfoHash: string | undefined;
  let stagingTorrentCacheId: string | undefined;
  let ownsStagingTorrentCache = false;
  let copiedTorrentMetadata = false;

  const cleanupStagingIfOwned = async () => {
    if (ownsStagingTorrentCache && stagingTorrentCacheId) {
      await deps.removeTorrentMetadata(stagingTorrentCacheId).catch(error => {
        console.warn('Failed to remove temporary auto-start torrent metadata:', error);
      });
    }
  };

  if (isTorrent) {
    if (isMagnetUrl(sourceUrl)) {
      downloadUrl = sourceUrl;
      torrentInfoHash = extractMagnetInfoHash(sourceUrl);
    } else {
      const hasExtensionStagingCache = Boolean(request.torrent_path && request.request_id);
      stagingTorrentCacheId = hasExtensionStagingCache
        ? request.request_id!
        : `auto-${id}`;
      ownsStagingTorrentCache = !hasExtensionStagingCache;
      let inspectTimedOut = false;
      try {
        const proxy = await deps.getProxyArgs(deps.getSettings(), sourceUrl);
        const inspectPromise = deps.inspectTorrent({
          source: request.torrent_path || sourceUrl,
          id: stagingTorrentCacheId,
          cache: true,
          proxy: proxy ?? undefined,
          headers: headers || undefined,
          cookies: cookies || undefined,
          cookieScopes: request.cookie_scopes || undefined,
          torrent: true
        });
        // If inspect_torrent finishes writing a temporary cache after the
        // timeout has already fallen back to the Add window, delete that
        // late orphan file instead of leaving it on disk.
        if (ownsStagingTorrentCache && stagingTorrentCacheId) {
          const orphanCacheId = stagingTorrentCacheId;
          void inspectPromise.then(
            () => {
              if (inspectTimedOut) {
                void deps.removeTorrentMetadata(orphanCacheId).catch(() => undefined);
              }
            },
            () => undefined
          );
        }
        const torrentData = await withTimeout(
          inspectPromise,
          deps.torrentInspectTimeoutMs ?? AUTO_START_TORRENT_INSPECT_TIMEOUT_MS
        );
        torrentInfoHash = torrentData.infoHash;
        downloadUrl = `torrent:${torrentData.infoHash}`;
        fileName = canonicalizeDownloadFileName(
          torrentData.name?.trim() || request.filename?.trim() || fileNameFromUrl(sourceUrl)
        );
        sizeBytes = torrentData.totalBytes || undefined;
        size = sizeBytes ? formatBytes(sizeBytes) : undefined;
      } catch (error) {
        inspectTimedOut = true;
        console.warn('Auto-start torrent inspection failed; falling back to Add window:', error);
        await cleanupStagingIfOwned();
        return { outcome: 'fallback', reason: 'torrent-inspect-failed' };
      }
    }
  } else {
    const settings = deps.getSettings();
    const login = deps.getSiteLogin(sourceUrl, settings);
    if (login && !settings.keychainAccessReady && !settings.keychainPromptDismissed) {
      settings.setShowKeychainModal(true);
      return { outcome: 'fallback', reason: 'keychain-required' };
    }
    let keychainPassword: string | null = null;
    if (login && settings.keychainAccessReady) {
      try {
        keychainPassword = await deps.getKeychainPassword(login.id);
      } catch (error) {
        console.warn('Could not fetch keychain password for auto-start probe:', error);
      }
    }
    let proxy: string | null;
    try {
      proxy = await deps.getProxyArgs(deps.getSettings(), sourceUrl);
    } catch (error) {
      console.warn('Auto-start proxy resolution failed; falling back to Add window:', error);
      return { outcome: 'fallback', reason: 'proxy-error' };
    }
    try {
      const meta = await withTimeout(
        deps.fetchMetadata({
          url: sourceUrl,
          userAgent: settings.customUserAgent.trim() || null,
          username: typeof keychainPassword === 'string' && keychainPassword.trim()
            ? login?.username || null
            : null,
          password: keychainPassword,
          headers: headers || null,
          cookies: cookies || null,
          cookieScopes: request.cookie_scopes || null,
          proxy,
          deferCookies: !isGoogleAuthenticatedCaptureUrl(sourceUrl)
        }),
        deps.metadataTimeoutMs ?? AUTO_START_METADATA_TIMEOUT_MS
      );
      fileName = canonicalizeDownloadFileName(
        request.filename?.trim() || meta.filename || fileNameFromUrl(sourceUrl)
      );
      sizeBytes = meta.size_bytes || undefined;
      size = meta.size_bytes ? meta.size : undefined;
      resumable = meta.resumable;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.trim().toLowerCase().startsWith('ssrf blocked:')) {
        return { outcome: 'fallback', reason: 'ssrf-blocked' };
      }
      // Non-SSRF metadata probe errors or timeouts fall back to the
      // browser-suggested or URL-derived filename, matching AddDownloadsModal.
      console.warn('Auto-start metadata probe fell back to suggested filename:', error);
    }
  }

  // Re-check shutdown and eligibility after async probes in case exit began or
  // settings changed mid-flight. Never surface the Add modal on an exiting app.
  if (deps.isShuttingDown?.()) {
    await cleanupStagingIfOwned();
    return { outcome: 'shutdown-aborted' };
  }
  const currentSettings = deps.getSettings();
  if (!currentSettings.autoStartDownloads || currentSettings.askWhereToSaveEachFile) {
    await cleanupStagingIfOwned();
    return { outcome: 'fallback', reason: 'ineligible' };
  }

  const currentDownloads = deps.getDownloads();
  if (hasActiveDuplicate(currentDownloads, downloadUrl, torrentInfoHash)) {
    await cleanupStagingIfOwned();
    return { outcome: 'fallback', reason: 'active-duplicate' };
  }

  const category = categoryForFileName(
    fileName,
    isTorrent,
    currentSettings.downloadCategories
  );
  const initialLocation = resolveInitialAddWindowLocation(
    currentSettings.baseDownloadFolder,
    currentSettings.rememberLastUsedDownloadDirectory,
    currentSettings.lastUsedDownloadDirectory
  );
  let destination: string;
  try {
    destination = initialLocation.isManual
      ? await expandTilde(initialLocation.path)
      : await resolveCategoryDestination(currentSettings, category);
  } catch (error) {
    console.error('Auto-start destination resolution failed:', error);
    await cleanupStagingIfOwned();
    return { outcome: 'fallback', reason: 'destination-check-failed' };
  }

  if (!isTorrent) {
    const platformOs = await deps.getPlatformOs().catch(() => 'unknown');
    const uniqueName = await findUniqueAutoStartFileName({
      fileName,
      destination,
      downloads: deps.getDownloads(),
      settings: currentSettings,
      platformOs,
      inspectDownloadTarget: deps.inspectDownloadTarget
    });
    if (!uniqueName.ok) {
      return { outcome: 'fallback', reason: 'destination-check-failed' };
    }
    fileName = uniqueName.fileName;
  }

  if (isTorrent && !isMagnetUrl(sourceUrl) && stagingTorrentCacheId) {
    try {
      torrentPath = await deps.copyTorrentMetadata({
        sourceId: stagingTorrentCacheId,
        targetId: id,
        expectedInfoHash: torrentInfoHash
      });
      copiedTorrentMetadata = true;
    } catch (error) {
      console.warn('Auto-start torrent metadata copy failed; falling back to Add window:', error);
      await cleanupStagingIfOwned();
      return { outcome: 'fallback', reason: 'torrent-inspect-failed' };
    }
  }

  const finalCategory = categoryForFileName(
    fileName,
    isTorrent,
    currentSettings.downloadCategories
  );
  const draft: DownloadDraft = {
    id,
    url: downloadUrl,
    fileName,
    category: finalCategory,
    dateAdded: new Date().toISOString(),
    connections: isTorrent ? undefined : currentSettings.perServerConnections,
    headers: isTorrent ? undefined : headers || undefined,
    cookies: isTorrent ? undefined : cookies || undefined,
    destination: initialLocation.isManual || finalCategory !== category ? destination : undefined,
    isMedia: false,
    resumable,
    isTorrent,
    torrentPath,
    torrentInfoHash,
    size,
    sizeBytes
  };

  try {
    const started = await deps.addDownload(draft);
    const persisted = started || deps.getDownloads().some(row => row.id === id);
    if (persisted) {
      if (isTorrent && stagingTorrentCacheId && stagingTorrentCacheId !== id) {
        await deps.removeTorrentMetadata(stagingTorrentCacheId).catch(error => {
          console.warn('Failed to remove staging torrent metadata after auto-start:', error);
        });
      }
      return started
        ? { outcome: 'started', id, fileName }
        : { outcome: 'persisted-not-started', id, fileName };
    }
    if (copiedTorrentMetadata) {
      await deps.removeTorrentMetadata(id).catch(() => undefined);
    }
    await cleanupStagingIfOwned();
    return { outcome: 'fallback', reason: 'add-failed' };
  } catch (error) {
    console.error('Auto-start addDownload failed:', error);
    const persisted = deps.getDownloads().some(row => row.id === id);
    if (!persisted && copiedTorrentMetadata) {
      await deps.removeTorrentMetadata(id).catch(() => undefined);
    }
    if (persisted) {
      if (isTorrent && stagingTorrentCacheId && stagingTorrentCacheId !== id) {
        await deps.removeTorrentMetadata(stagingTorrentCacheId).catch(cleanupError => {
          console.warn('Failed to remove staging torrent metadata after auto-start:', cleanupError);
        });
      }
      return { outcome: 'persisted-not-started', id, fileName };
    }
    await cleanupStagingIfOwned();
    return { outcome: 'fallback', reason: 'add-failed' };
  }
};
