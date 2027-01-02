import {
  canonicalizeDownloadFileName,
  fileNameFromUrl,
  isDirectMediaManifestUrl,
  isHttpMediaRouteUrl,
  isMediaUrl,
  type MediaMode
} from './downloads';
import type { MediaPlaylistMetadata } from '../bindings/MediaPlaylistMetadata';
import type { MediaSubtitleTrack } from '../bindings/MediaSubtitleTrack';
import type { MediaAudioTrack } from '../bindings/MediaAudioTrack';
import type { MediaStreamTrack } from '../bindings/MediaStreamTrack';
import type { MediaDashPeriod } from '../bindings/MediaDashPeriod';
import type { MediaDecryptionConfig } from '../bindings/MediaDecryptionConfig';
import type { MediaPostProcessOptions } from '../bindings/MediaPostProcessOptions';
import type { MediaDefaults } from '../bindings/MediaDefaults';
import type { TorrentFile } from '../bindings/TorrentFile';
import type { TorrentWebSeedDraft } from './downloads';
import { isValidMagnetUrl } from './url';
import i18n from '../i18n';
import { localePluralVariant } from '../i18n/locales';

export type MetadataStatus = 'loading' | 'ready' | 'fallback' | 'metadata-error' | 'invalid';

export type MetadataBlockedReason =
  | 'unsafe-url'
  | 'cookie-file'
  | 'cookie-profile'
  | 'cookie-permission'
  | 'youtube-bot'
  | 'youtube-auth'
  | 'youtube-po-token'
  | 'vimeo-auth'
  | 'zoom-passcode';

export const classifyMediaMetadataError = (message: string): Exclude<MetadataBlockedReason, 'unsafe-url'> | undefined => {
  const lower = message.toLowerCase();
  if (lower.includes('[vimeo') && (
    lower.includes('only works when logged-in')
    || lower.includes('login required')
    || lower.includes('private video')
  )) return 'vimeo-auth';
  if (lower.includes('[zoom') && lower.includes('passcode')) return 'zoom-passcode';
  if (lower.includes('media_cookie_file_invalid')) return 'cookie-file';
  if (lower.includes('media_cookie_profile_invalid')) return 'cookie-profile';
  if (lower.includes('media_cookie_permission_denied')) return 'cookie-permission';
  if (
    lower.includes('po token')
    || lower.includes('po_token')
    || lower.includes('proof of origin token')
  ) return 'youtube-po-token';
  if (
    lower.includes('sign in to confirm')
    || lower.includes('not a bot')
    || lower.includes('automated queries')
    || lower.includes('bot detection')
  ) return 'youtube-bot';
  if (
    lower.includes('sign in')
    || lower.includes('authentication')
    || lower.includes('login required')
    || lower.includes('private video')
    || lower.includes('age-restricted')
  ) return 'youtube-auth';
  return undefined;
};

export interface AddMediaFormat {
  name: string;
  quality?: string;
  selector: string;
  ext: string;
  formatLabel: string;
  detail: string;
  type: string;
  bytes: number;
  isApproximate?: boolean;
}

export type MediaType = 'Audio' | 'Video';

export interface MediaSelection {
  mediaType: MediaType;
  format: string;
  quality: string;
}

export interface AddDownloadDraftRow {
  id: string;
  sourceUrl: string;
  downloadUrl: string;
  file: string;
  size?: string;
  sizeBytes?: number;
  status: MetadataStatus;
  generation: number;
  requestContextVersion?: number;
  isMedia: boolean;
  /** Explicit Add-window routing choice; absent means legacy Auto behavior. */
  mediaMode?: MediaMode;
  /** True when the user explicitly selected `mediaMode` on this row. */
  mediaModeUserSet?: boolean;
  isNzb?: boolean;
  resumable?: boolean;
  formats?: AddMediaFormat[];
  selectedFormat?: number;
  mediaSubtitles?: MediaSubtitleTrack[];
  mediaAudioTracks?: MediaAudioTrack[];
  mediaRawTracks?: MediaStreamTrack[];
  mediaDashPeriods?: MediaDashPeriod[];
  mediaIsLive?: boolean;
  mediaLiveStatus?: string;
  mediaHasEncryptedFormats?: boolean;
  mediaStreamProtocol?: string;
  mediaOptions?: MediaPostProcessOptions;
  /** Transient in-memory decryption keys; never persisted to disk/SQLite. */
  mediaDecryptionConfig?: MediaDecryptionConfig;
  showAllMediaTracks?: boolean;
  /** User-approved use of yt-dlp's default format after eligible metadata failure. */
  mediaFormatFallback?: 'yt-dlp-default';
  isPlaylist?: boolean;
  playlistSourceUrl?: string;
  playlistTitle?: string;
  playlistIndex?: number;
  playlistCount?: number;
  playlistEntryTitle?: string;
  playlistError?: string;
  metadataBlockedReason?: MetadataBlockedReason;
  selected?: boolean;
  /** Opaque native fingerprint captured for an exact unmanaged-file replace. */
  replaceExistingFingerprint?: string;
  isTorrent?: boolean;
  torrentPath?: string;
  torrentCacheId?: string;
  torrentInfoHash?: string;
  torrentFiles?: TorrentFile[];
  /** Best-effort metadata enrichment state for directly admitted magnets. */
  torrentMetadataStatus?: 'loading' | 'ready' | 'error';
  selectedTorrentFileIndices?: number[];
  torrentSeedTime?: number;
  torrentSeedRatio?: number;
  torrentUploadLimit?: string;
  torrentMaxPeers?: number;
  torrentPeerSpeedLimit?: string;
  torrentCheckIntegrity?: boolean;
  torrentTrackers?: string;
  torrentExcludeTrackers?: string;
  torrentWebSeedRows?: TorrentWebSeedDraft[];
}

/**
 * Redirect targets are request-time details, not durable download identity.
 * Providers such as GitHub sign those targets with short-lived credentials,
 * so retries must start from the source URL and resolve a fresh target.
 */
export const durableDownloadUrl = (sourceUrl: string): string => sourceUrl.trim();

const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'ftp:', 'sftp:', 'magnet:']);

export const isLocalNzbPath = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'file:') {
      return parsed.pathname.toLowerCase().endsWith('.nzb');
    }
  } catch {
    // Native filesystem paths are handled below.
  }
  return value.toLowerCase().endsWith('.nzb')
    && (value.startsWith('/') || /^[a-z]:[\\/]/i.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value));
};

export const normalizeLocalNzbPath = (value: string): string => {
  const trimmed = value.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'file:') {
      let decoded = decodeURIComponent(parsed.pathname);
      // Windows file:///C:/Users/... -> C:/Users/...
      if (/^\/[a-z]:[\\/]/i.test(decoded)) {
        decoded = decoded.slice(1);
      } else if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
        decoded = `\\\\${parsed.hostname}${decoded.replace(/\//g, '\\')}`;
      }
      return decoded;
    }
  } catch {
    // Native filesystem paths are returned verbatim.
  }
  return trimmed;
};

export const mediaOptionsFromDefaults = (
  defaults?: Partial<MediaDefaults> | null,
  options?: { isLive?: boolean; liveStatus?: string }
): MediaPostProcessOptions => {
  const isLive = options?.isLive === true;
  const isUpcoming = options?.liveStatus === 'is_upcoming';
  return {
    subtitleMode: defaults?.subtitleMode ?? 'none',
    subtitleFormat: defaults?.subtitleFormat ?? 'srt',
    subtitleLangs: Array.isArray(defaults?.subtitleLangs) ? [...defaults.subtitleLangs] : [],
    includeAutoSubtitles: defaults?.includeAutoSubtitles === true,
    audioFormatId: undefined,
    audioFormatIds: [],
    embedMetadata: defaults?.embedMetadata === true,
    embedThumbnail: defaults?.embedThumbnail === true,
    embedChapters: defaults?.embedChapters === true,
    sponsorBlock: defaults?.sponsorBlock ?? 'off',
    timeRangeStart: undefined,
    timeRangeEnd: undefined,
    liveFromStart: false,
    liveRecordLimitSecs: undefined,
    waitForVideo: isUpcoming,
    hlsUseMpegts: (isLive || isUpcoming) && defaults?.hlsUseMpegtsLive !== false,
    strictSegments: defaults?.strictSegments === true,
    appendUrlParams: false,
    hlsSplitDiscontinuity: false,
    adKeywords: [],
    selectedDashPeriods: [],
  };
};

const parseMediaFormatHeight = (quality?: string): number | null => {
  if (!quality) return null;
  const trimmed = quality.trim().toLowerCase();
  const dimMatch = trimmed.match(/\b\d{2,5}x(\d{2,5})\b/);
  if (dimMatch) {
    const h = Number.parseInt(dimMatch[1], 10);
    return Number.isFinite(h) && h > 0 ? h : null;
  }
  const pMatch = trimmed.match(/(?:^|\b)(\d{2,5})p\b/);
  if (pMatch) {
    const h = Number.parseInt(pMatch[1], 10);
    return Number.isFinite(h) && h > 0 ? h : null;
  }
  const plain = Number.parseInt(trimmed, 10);
  return Number.isFinite(plain) && plain > 0 ? plain : null;
};

export const selectPreferredMediaFormatIndex = (
  formats: AddMediaFormat[],
  defaults?: Partial<MediaDefaults> | null
): number => {
  if (formats.length === 0 || !defaults) return 0;

  if (defaults.preferredQuality === 'audio') {
    const preferredAudio = (defaults.preferredAudioFormat || 'm4a').toLowerCase();
    const exactAudio = formats.findIndex(
      format => format.type === 'Audio' && format.ext.toLowerCase() === preferredAudio
    );
    if (exactAudio >= 0) return exactAudio;
    const anyAudio = formats.findIndex(format => format.type === 'Audio');
    if (anyAudio >= 0) return anyAudio;
    return 0;
  }

  const container = (defaults.preferredVideoContainer || 'mkv').toLowerCase();
  const videoFormats = formats
    .map((format, index) => ({
      format,
      index,
      height: parseMediaFormatHeight(format.quality),
    }))
    .filter(({ format }) => format.type !== 'Audio');
  if (videoFormats.length === 0) return 0;

  const rankedVideo = [...videoFormats].sort((left, right) => {
    const heightDiff = (right.height ?? -1) - (left.height ?? -1);
    if (heightDiff !== 0) return heightDiff;
    return left.index - right.index;
  });

  if (!defaults.preferredQuality || defaults.preferredQuality === 'best') {
    const top = rankedVideo[0];
    const bestContainerMatch = rankedVideo.find(
      candidate =>
        candidate.height === top.height
        && candidate.format.ext.toLowerCase() === container
    );
    return bestContainerMatch ? bestContainerMatch.index : top.index;
  }

  const targetHeight = parseMediaFormatHeight(defaults.preferredQuality);
  if (targetHeight !== null) {
    const exact = rankedVideo.find(
      candidate =>
        candidate.height === targetHeight
        && candidate.format.ext.toLowerCase() === container
    );
    if (exact) return exact.index;
    const sameHeight = rankedVideo.find(candidate => candidate.height === targetHeight);
    if (sameHeight) return sameHeight.index;
    const belowOrEqual = rankedVideo.find(
      candidate =>
        candidate.height !== null
        && candidate.height <= targetHeight
        && candidate.format.ext.toLowerCase() === container
    ) ?? rankedVideo.find(
      candidate => candidate.height !== null && candidate.height <= targetHeight
    );
    if (belowOrEqual) return belowOrEqual.index;
  }

  return rankedVideo[0].index;
};

const isLocalTorrentPath = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'file:') {
      return parsed.pathname.toLowerCase().endsWith('.torrent');
    }
  } catch {
    // A native Windows path is not a URL, even though URL parsing may treat
    // its drive letter as a scheme.
  }
  return value.toLowerCase().endsWith('.torrent')
    && (value.startsWith('/') || /^[a-z]:[\\/]/i.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value));
};

export const isRemoteTorrentUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && parsed.pathname.toLowerCase().endsWith('.torrent');
  } catch {
    return false;
  }
};

export const isMagnetUrl = (value: string): boolean => {
  try {
    return new URL(value).protocol === 'magnet:';
  } catch {
    return false;
  }
};

export const isMagnetTorrentRow = (
  row: Pick<AddDownloadDraftRow, 'isTorrent' | 'sourceUrl'>
): boolean => row.isTorrent === true && isMagnetUrl(row.sourceUrl);

export const isAddDownloadMetadataLoading = (
  row: Pick<AddDownloadDraftRow, 'status' | 'isTorrent' | 'sourceUrl' | 'torrentMetadataStatus'>
): boolean => row.status === 'loading'
  || (isMagnetTorrentRow(row) && row.torrentMetadataStatus === 'loading');

export const isAddDownloadMetadataError = (
  row: Pick<AddDownloadDraftRow, 'status' | 'isTorrent' | 'sourceUrl' | 'torrentMetadataStatus'>
): boolean => row.status === 'metadata-error'
  || (isMagnetTorrentRow(row) && row.torrentMetadataStatus === 'error');

export const isMetadataRefreshableRow = (row: AddDownloadDraftRow): boolean =>
  row.status !== 'loading'
  && (row.status === 'metadata-error'
    || (isMagnetTorrentRow(row) && row.torrentMetadataStatus !== 'loading'));

export const canUseYtDlpDefaultMediaFormat = (row: AddDownloadDraftRow): boolean =>
  row.status === 'metadata-error'
  && row.isMedia === true
  && !row.isPlaylist
  && row.metadataBlockedReason === undefined
  && row.mediaFormatFallback !== 'yt-dlp-default'
  && isHttpMediaRouteUrl(row.sourceUrl);

export const selectYtDlpDefaultMediaFormat = (
  row: AddDownloadDraftRow
): AddDownloadDraftRow => canUseYtDlpDefaultMediaFormat(row)
  ? { ...row, mediaFormatFallback: 'yt-dlp-default' }
  : row;

export const isYtDlpDefaultMediaFormatSelected = (
  row: Pick<AddDownloadDraftRow, 'sourceUrl' | 'status' | 'isMedia' | 'isPlaylist' | 'mediaFormatFallback' | 'metadataBlockedReason'>
): boolean => row.status === 'metadata-error'
  && row.isMedia === true
  && !row.isPlaylist
  && row.mediaFormatFallback === 'yt-dlp-default'
  && row.metadataBlockedReason === undefined
  && isHttpMediaRouteUrl(row.sourceUrl);

type ParsedInput = {
  identity: string;
  sourceUrl: string;
  valid: boolean;
  isTorrent?: boolean;
  isNzb?: boolean;
  isPlaylist?: boolean;
  playlistSourceUrl?: string;
  playlistTitle?: string;
  playlistIndex?: number;
  playlistCount?: number;
  playlistEntryTitle?: string;
  requestContextVersion?: number;
  selected?: boolean;
};

export const isYouTubePlaylistUrl = (rawUrl: string): boolean => {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const hostname = url.hostname.toLowerCase();
    const isYouTube = hostname === 'youtube.com' || hostname.endsWith('.youtube.com');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    return isYouTube && pathname === '/playlist' && Boolean(url.searchParams.get('list'));
  } catch {
    return false;
  }
};

export const playlistFilePrefix = (
  playlistIndex: number | undefined,
  playlistCount: number | undefined
): string => {
  if (!playlistIndex || playlistIndex < 1) return '';
  const width = Math.max(3, String(playlistCount || playlistIndex).length);
  return `${String(playlistIndex).padStart(width, '0')} - `;
};

type PlaylistExpansions = Readonly<Record<string, MediaPlaylistMetadata>>;

export const tokenizeAddInputUrls = (rawText: string): string[] => {
  const tokens: string[] = [];
  for (const rawLine of rawText.split('\n')) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine) continue;
    if (isLocalTorrentPath(trimmedLine) || isLocalNzbPath(trimmedLine)) {
      tokens.push(trimmedLine);
    } else {
      tokens.push(
        ...trimmedLine.split(/\s+(?=(?:https?|ftp|sftp|magnet):)/i).filter(Boolean)
      );
    }
  }
  return tokens;
};

const parseInputLines = (
  rawText: string,
  playlistExpansions: PlaylistExpansions,
  requestContextVersions: Readonly<Record<string, number>>,
  selectedBySourceUrl: Readonly<Record<string, boolean>>
): ParsedInput[] => {
  const seen = new Set<string>();
  const parsed: ParsedInput[] = [];

  for (const line of tokenizeAddInputUrls(rawText)) {
      let sourceUrl = line;
      let valid = false;
      let isTorrent = false;
      let isNzb = false;
      if (isLocalTorrentPath(line)) {
        valid = true;
        isTorrent = true;
      } else if (isLocalNzbPath(line)) {
        valid = true;
        isNzb = true;
      }
      try {
        if (!isTorrent && !isNzb) {
          const url = new URL(line);
          if (ALLOWED_SCHEMES.has(url.protocol)) {
            if (url.protocol === 'magnet:') {
              valid = isValidMagnetUrl(line);
            } else {
              valid = Boolean(url.hostname);
            }
          }
          isTorrent = valid && (url.protocol === 'magnet:' || isRemoteTorrentUrl(sourceUrl));
          if (valid) sourceUrl = url.href;
        }
      } catch {
        valid = false;
      }

    const identity = valid ? sourceUrl : `invalid:${line}`;
    if (seen.has(identity)) continue;
    seen.add(identity);

    if (valid && isYouTubePlaylistUrl(sourceUrl)) {
      const expansion = playlistExpansions[sourceUrl];
      if (expansion) {
        const playlistSelected = selectedBySourceUrl[sourceUrl] !== false;
        let validEntryCount = 0;
        for (const [position, entry] of expansion.entries.entries()) {
          let entryUrl: string;
          try {
            const parsedEntryUrl = new URL(entry.url);
            if (!ALLOWED_SCHEMES.has(parsedEntryUrl.protocol)) continue;
            entryUrl = parsedEntryUrl.href;
          } catch {
            continue;
          }
          validEntryCount++;
          if (seen.has(entryUrl)) continue;
          seen.add(entryUrl);
          parsed.push({
            identity: entryUrl,
            sourceUrl: entryUrl,
            valid: true,
            playlistSourceUrl: sourceUrl,
            playlistTitle: expansion.title,
            playlistIndex: entry.playlist_index || position + 1,
            playlistCount: expansion.entry_count || expansion.entries.length,
            playlistEntryTitle: entry.title,
            requestContextVersion: requestContextVersions[sourceUrl],
            selected: selectedBySourceUrl[entryUrl] ?? playlistSelected
          });
        }
        // The playlist has been successfully discovered even when every
        // entry was already represented by another input row. Do not put the
        // source playlist back into loading state in that case.
        if (validEntryCount > 0) {
          continue;
        }
      }
    }

    parsed.push({
      identity,
      sourceUrl,
      valid,
      isTorrent,
      isNzb,
      isPlaylist: valid && !isTorrent && !isNzb && isYouTubePlaylistUrl(sourceUrl),
      requestContextVersion: valid ? requestContextVersions[sourceUrl] : undefined,
      selected: selectedBySourceUrl[sourceUrl] !== false
    });
  }

  return parsed;
};

export const reconcileDownloadRows = (
  rawText: string,
  currentRows: AddDownloadDraftRow[],
  pendingFilename?: string,
  forceMediaUrls: ReadonlySet<string> = new Set(),
  createId: () => string = () => crypto.randomUUID(),
  requestFilenames: Readonly<Record<string, string>> = {},
  requestContextVersions: Readonly<Record<string, number>> = {},
  playlistExpansions: PlaylistExpansions = {},
  selectedBySourceUrl: Readonly<Record<string, boolean>> = {},
  forceTorrentUrls: ReadonlySet<string> = new Set(),
  requestTorrentPaths: Readonly<Record<string, string>> = {},
  requestTorrentCacheIds: Readonly<Record<string, string>> = {},
  mediaModesBySourceUrl: Readonly<Record<string, MediaMode>> = {}
): AddDownloadDraftRow[] => {
  const inputs = parseInputLines(
    rawText,
    playlistExpansions,
    requestContextVersions,
    selectedBySourceUrl
  );
  const existing = new Map(currentRows.map(row => [row.sourceUrl, row]));

  return inputs.map(input => {
    const preserved = existing.get(input.sourceUrl);
    const contextChangedForPreserved = Boolean(
      preserved
      && input.requestContextVersion !== undefined
      && input.requestContextVersion !== preserved.requestContextVersion
    );
    const preservedExplicitMode = preserved?.mediaMode
      && (preserved.mediaMode !== 'auto'
        || (preserved.mediaModeUserSet === true && !contextChangedForPreserved))
      ? preserved.mediaMode
      : undefined;
    const preservedLegacyMediaMode = preserved?.mediaMode === undefined && Boolean(preserved?.isMedia)
      ? 'media'
      : undefined;
    const requestedMediaMode = mediaModesBySourceUrl[input.sourceUrl]
      || preservedExplicitMode
      || preservedLegacyMediaMode
      || (input.valid && forceMediaUrls.has(input.sourceUrl) ? 'media' : 'auto');
    const mediaMode = input.isNzb
      ? 'auto'
      : requestedMediaMode === 'media' && !isHttpMediaRouteUrl(input.sourceUrl)
        ? 'file'
        : requestedMediaMode;
    const automaticallyMedia = input.valid
      && !input.isTorrent
      && !input.isNzb
      && isHttpMediaRouteUrl(input.sourceUrl)
      && (Boolean(input.isPlaylist)
        || Boolean(input.playlistSourceUrl)
        || isMediaUrl(input.sourceUrl)
        || isDirectMediaManifestUrl(input.sourceUrl));
    const isMedia = input.valid
      && !input.isTorrent
      && !input.isNzb
      && (mediaMode === 'media' || (mediaMode === 'auto' && automaticallyMedia));
    if (preserved) {
      const forcedTorrent = input.valid && !input.isNzb && forceTorrentUrls.has(input.sourceUrl);
      const requestContextVersion = input.requestContextVersion;
      const contextChanged = contextChangedForPreserved;
      const playlistContextChanged = preserved.playlistSourceUrl !== input.playlistSourceUrl
        || preserved.playlistTitle !== input.playlistTitle
        || preserved.playlistIndex !== input.playlistIndex
        || preserved.playlistCount !== input.playlistCount
        || preserved.playlistEntryTitle !== input.playlistEntryTitle;
      const mediaRoutingChanged = isMedia !== preserved.isMedia;
      const mediaModeChanged = mediaMode !== (preserved.mediaMode || 'auto');
      if (mediaRoutingChanged
        || (forcedTorrent && !preserved.isTorrent)
        || contextChanged
        || playlistContextChanged) {
        const nextGeneration = preserved.generation + 1;
        const requestedFilename = input.playlistSourceUrl
          ? `${playlistFilePrefix(input.playlistIndex, input.playlistCount)}${input.playlistEntryTitle || 'video'}`
          : requestFilenames[input.sourceUrl];
        return {
          ...preserved,
          downloadUrl: input.sourceUrl,
          file: contextChanged || playlistContextChanged
            ? canonicalizeDownloadFileName(requestedFilename || fileNameFromUrl(input.sourceUrl))
            : preserved.file,
          status: input.isTorrent && isMagnetUrl(input.sourceUrl) ? 'ready' : 'loading',
          torrentMetadataStatus: input.isTorrent && isMagnetUrl(input.sourceUrl) ? 'loading' : undefined,
          generation: nextGeneration,
          requestContextVersion,
          isMedia,
          mediaMode,
          isTorrent: input.isTorrent || forcedTorrent,
          size: undefined,
          sizeBytes: undefined,
          resumable: undefined,
          // Any routing/context invalidation makes the prior media metadata
          // stale, regardless of the new route. Keeping it on a media -> file
          // transition lets a later refresh resurrect an old format choice.
          formats: undefined,
          selectedFormat: undefined,
          mediaSubtitles: undefined,
          mediaAudioTracks: undefined,
          mediaRawTracks: undefined,
          mediaDashPeriods: undefined,
          mediaIsLive: undefined,
          mediaLiveStatus: undefined,
          mediaHasEncryptedFormats: undefined,
          mediaStreamProtocol: undefined,
          mediaOptions: undefined,
          mediaDecryptionConfig: undefined,
          showAllMediaTracks: undefined,
          mediaFormatFallback: undefined,
          isPlaylist: input.isPlaylist,
          playlistSourceUrl: input.playlistSourceUrl,
          playlistTitle: input.playlistTitle,
          playlistIndex: input.playlistIndex,
          playlistCount: input.playlistCount,
          playlistEntryTitle: input.playlistEntryTitle,
          playlistError: undefined,
          metadataBlockedReason: undefined,
          torrentPath: requestTorrentPaths[input.sourceUrl],
          torrentCacheId: requestTorrentCacheIds[input.sourceUrl]
            || (input.isTorrent || forcedTorrent ? `${preserved.id}-${nextGeneration}` : undefined),
          torrentInfoHash: undefined,
          torrentFiles: undefined,
          selectedTorrentFileIndices: undefined
        };
      }
      if (mediaModeChanged) {
        return { ...preserved, mediaMode };
      }
      // Direct magnets are admission-ready even when their optional metadata
      // preview was never requested. Migrate drafts created by the old
      // fallback classification so the Add window cannot imply that the
      // transfer itself is a fallback download.
      if (preserved.status === 'fallback'
        && input.valid
        && input.isTorrent
        && isMagnetUrl(input.sourceUrl)) {
        return {
          ...preserved,
          downloadUrl: input.sourceUrl,
          status: 'ready',
          isTorrent: true,
          torrentMetadataStatus: 'loading',
          torrentPath: undefined,
          torrentCacheId: undefined,
          torrentInfoHash: undefined,
          torrentFiles: undefined,
          selectedTorrentFileIndices: undefined
        };
      }
      return preserved;
    }

    const requestedFilename = input.playlistSourceUrl
      ? `${playlistFilePrefix(input.playlistIndex, input.playlistCount)}${input.playlistEntryTitle || 'video'}`
      : requestFilenames[input.sourceUrl]
      || (inputs.length === 1 ? pendingFilename : undefined);
    const fallback = canonicalizeDownloadFileName(
      requestedFilename
      || (input.isNzb
        ? normalizeLocalNzbPath(input.sourceUrl).split(/[\\/]/).filter(Boolean).pop() || 'download.nzb'
        : fileNameFromUrl(input.sourceUrl))
    );

    const id = createId();
    const generation = input.valid ? 1 : 0;
    return {
      id,
      sourceUrl: input.sourceUrl,
      downloadUrl: input.sourceUrl,
      file: fallback,
      // A magnet already contains the transfer identity. Metadata is useful
      // for the preview, but it is not required to admit the transfer. Keep
      // the probe best-effort so the Add window never blocks a valid magnet
      // on the bounded native probe timeout. Local .nzb files are imported
      // directly without remote metadata probing.
      status: input.valid
        ? (input.isNzb || (input.isTorrent && isMagnetUrl(input.sourceUrl))) ? 'ready' : 'loading'
        : 'invalid',
      generation,
      requestContextVersion: input.requestContextVersion,
      isMedia,
      mediaMode,
      isNzb: input.valid && Boolean(input.isNzb),
      isTorrent: input.valid && !input.isNzb && (Boolean(input.isTorrent) || forceTorrentUrls.has(input.sourceUrl)),
      isPlaylist: input.isPlaylist,
      playlistSourceUrl: input.playlistSourceUrl,
      playlistTitle: input.playlistTitle,
      playlistIndex: input.playlistIndex,
      playlistCount: input.playlistCount,
      playlistEntryTitle: input.playlistEntryTitle,
      metadataBlockedReason: undefined,
      torrentPath: requestTorrentPaths[input.sourceUrl],
      torrentCacheId: requestTorrentCacheIds[input.sourceUrl]
        || (input.valid && (input.isTorrent || forceTorrentUrls.has(input.sourceUrl))
          ? `${id}-${generation}`
          : undefined),
      torrentMetadataStatus: input.valid && input.isTorrent && isMagnetUrl(input.sourceUrl)
        ? 'loading'
        : undefined,
      selected: input.selected !== false
    };
  });
};

const automaticallyMediaRow = (
  row: Pick<AddDownloadDraftRow, 'sourceUrl' | 'isTorrent' | 'isPlaylist' | 'playlistSourceUrl'>
): boolean => !row.isTorrent
  && isHttpMediaRouteUrl(row.sourceUrl)
  && (Boolean(row.isPlaylist)
    || Boolean(row.playlistSourceUrl)
    || isMediaUrl(row.sourceUrl)
    || isDirectMediaManifestUrl(row.sourceUrl));

/**
 * Apply a user-selected media mode to a draft row. Switching the effective
 * route invalidates metadata and increments the generation so a late probe
 * from the previous route cannot update the row.
 */
export const applyMediaModeToRow = (
  row: AddDownloadDraftRow,
  mediaMode: MediaMode
): AddDownloadDraftRow => {
  if (row.isTorrent || row.isNzb) return { ...row, mediaMode: 'auto', isMedia: false };

  const effectiveMediaMode = mediaMode === 'media' && !isHttpMediaRouteUrl(row.sourceUrl)
    ? 'file'
    : mediaMode;

  const isPlaylist = effectiveMediaMode !== 'file' && isYouTubePlaylistUrl(row.sourceUrl);
  const isMedia = row.status !== 'invalid'
    && (effectiveMediaMode === 'media'
      || (effectiveMediaMode === 'auto' && automaticallyMediaRow({ ...row, isPlaylist })));
  if ((row.mediaMode || 'auto') === effectiveMediaMode && row.isMedia === isMedia && row.mediaModeUserSet === true) {
    return row;
  }
  if (row.isMedia === isMedia && Boolean(row.isPlaylist) === isPlaylist) {
    return { ...row, mediaMode: effectiveMediaMode, mediaModeUserSet: true };
  }

  const generation = row.generation + 1;
  return {
    ...row,
    mediaMode: effectiveMediaMode,
    mediaModeUserSet: true,
    isMedia,
    isPlaylist,
    downloadUrl: row.sourceUrl,
    status: row.status === 'invalid' ? 'invalid' : 'loading',
    generation,
    size: undefined,
    sizeBytes: undefined,
    resumable: undefined,
    formats: undefined,
    selectedFormat: undefined,
    mediaSubtitles: undefined,
    mediaAudioTracks: undefined,
    mediaOptions: undefined,
    mediaFormatFallback: undefined,
    playlistError: undefined,
    metadataBlockedReason: undefined
  };
};

const comparableUrl = (rawUrl: string): string => {
  try {
    return new URL(rawUrl).href;
  } catch {
    return rawUrl.trim();
  }
};

export const buildSelectedBySourceUrl = (
  rows: readonly Pick<AddDownloadDraftRow, 'sourceUrl' | 'playlistSourceUrl' | 'selected'>[],
  requestContexts: Readonly<Record<string, { replacesUrl?: string }>>
): Record<string, boolean> => {
  const selectedBySourceUrl: Record<string, boolean> = {};
  for (const row of rows) {
    const selected = row.selected !== false;
    selectedBySourceUrl[comparableUrl(row.sourceUrl)] = selected;
    if (row.playlistSourceUrl) {
      const playlistUrl = comparableUrl(row.playlistSourceUrl);
      if (!(playlistUrl in selectedBySourceUrl)) {
        selectedBySourceUrl[playlistUrl] = selected;
      }
    }
  }

  // Discovery changes the input URL while retaining the original row as its
  // logical identity. Carry an explicit unchecked state across that alias so
  // reconciliation cannot default the replacement manifest back to selected.
  for (const [url, context] of Object.entries(requestContexts)) {
    if (!context.replacesUrl) continue;
    const originalUrl = comparableUrl(context.replacesUrl);
    const replacementUrl = comparableUrl(url);
    if (originalUrl in selectedBySourceUrl && !(replacementUrl in selectedBySourceUrl)) {
      selectedBySourceUrl[replacementUrl] = selectedBySourceUrl[originalUrl];
    }
  }
  return selectedBySourceUrl;
};

export const buildMediaModesBySourceUrl = (
  rows: readonly Pick<AddDownloadDraftRow, 'sourceUrl' | 'mediaMode' | 'mediaModeUserSet'>[],
  requestContexts: Readonly<Record<string, { replacesUrl?: string }>>
): Record<string, MediaMode> => {
  const mediaModesBySourceUrl: Record<string, MediaMode> = {};
  for (const row of rows) {
    if (!row.mediaMode || (row.mediaMode === 'auto' && row.mediaModeUserSet !== true)) continue;
    mediaModesBySourceUrl[comparableUrl(row.sourceUrl)] = row.mediaMode;
  }

  // A discovered URL is a replacement for the same reviewed row. Carry only
  // explicit user routing choices across that identity change; the discovery
  // context's forced Media intent must not undo a prior Treat as File choice.
  for (const [url, context] of Object.entries(requestContexts)) {
    if (!context.replacesUrl) continue;
    const originalUrl = comparableUrl(context.replacesUrl);
    const replacementUrl = comparableUrl(url);
    if (originalUrl in mediaModesBySourceUrl && !(replacementUrl in mediaModesBySourceUrl)) {
      mediaModesBySourceUrl[replacementUrl] = mediaModesBySourceUrl[originalUrl];
    }
  }
  return mediaModesBySourceUrl;
};

export const appendRequestUrlsAfterVersion = (
  rawText: string,
  requestContexts: Readonly<Record<string, { version: number; replacesUrl?: string }>>,
  observedVersion: number
): string => {
  const lines = tokenizeAddInputUrls(rawText);
  const seen = new Set(lines.map(comparableUrl));
  const additions = Object.entries(requestContexts)
    .filter(([, context]) => context.version > observedVersion)
    .sort(([, left], [, right]) => left.version - right.version);

  for (const [url, context] of additions) {
    const identity = comparableUrl(url);
    if (context.replacesUrl) {
      const replacementIdentity = comparableUrl(context.replacesUrl);
      const replacementIndex = lines.findIndex(line => comparableUrl(line) === replacementIdentity);
      if (replacementIndex >= 0) {
        lines[replacementIndex] = url;
        seen.delete(replacementIdentity);
        seen.add(identity);
      }
      // A user edit, submit, or modal lifecycle reset removed the original
      // row. Never append a delayed discovery target into that new input.
      continue;
    }
    if (seen.has(identity)) continue;
    seen.add(identity);
    lines.push(url);
  }

  return lines.join('\n');
};

export const updateRowIfCurrent = (
  rows: AddDownloadDraftRow[],
  id: string,
  sourceUrl: string,
  generation: number,
  update: (row: AddDownloadDraftRow) => AddDownloadDraftRow
): AddDownloadDraftRow[] => rows.map(row =>
  row.id === id && row.sourceUrl === sourceUrl && row.generation === generation
    ? update(row)
    : row
);

export const refreshFailedMetadataRows = (
  rows: AddDownloadDraftRow[],
  selectedOnly = false
): AddDownloadDraftRow[] => rows.map(row => {
  if ((selectedOnly && row.selected === false) || !isMetadataRefreshableRow(row)) return row;
  const generation = row.generation + 1;
  return {
    ...row,
    status: 'loading',
    generation,
    metadataBlockedReason: undefined,
    mediaFormatFallback: undefined,
    ...(row.isTorrent
      ? {
        torrentPath: undefined,
        torrentCacheId: `${row.id}-${generation}`,
        torrentInfoHash: undefined,
        torrentFiles: undefined,
        torrentMetadataStatus: isMagnetTorrentRow(row) ? 'loading' : undefined,
        selectedTorrentFileIndices: undefined
      }
      : {})
  };
});

export const canSubmitMetadataRows = (rows: AddDownloadDraftRow[]): boolean => {
  const selectedRows = rows.filter(row => row.selected !== false);
  return selectedRows.length > 0
  && selectedRows.every(row =>
    row.status === 'ready'
    || (row.isTorrent === true && row.status === 'fallback')
    || (!row.isMedia && row.status === 'metadata-error' && !row.metadataBlockedReason)
    || isYtDlpDefaultMediaFormatSelected(row)
  );
};

export const mediaFormatSelectorForRow = (
  row: AddDownloadDraftRow
): string | undefined => {
  if (!row.isMedia || row.status !== 'ready' || row.selectedFormat === undefined) {
    return undefined;
  }
  return row.formats?.[row.selectedFormat]?.selector;
};

const normalizeMediaQualityLabel = (value: string | undefined): string => {
  const normalized = value
    ?.replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized && normalized.length <= 48 ? normalized : '';
};

export const mediaQualityForFormat = (
  format: Pick<AddMediaFormat, 'quality' | 'name' | 'type' | 'formatLabel' | 'ext'>
): string => {
  const explicitQuality = normalizeMediaQualityLabel(format.quality);
  if (explicitQuality) return explicitQuality;

  const nameQuality = normalizeMediaQualityLabel(format.name.trim().split(/\s+/)[0]);
  if (nameQuality) return nameQuality;

  const label = normalizeMediaQualityLabel(format.formatLabel);
  return label || normalizeMediaQualityLabel(format.type) || normalizeMediaQualityLabel(format.ext.toUpperCase()) || 'Media';
};

export const mediaTypeForFormat = (
  format: Pick<AddMediaFormat, 'type'>
): MediaType => format.type.toLowerCase().includes('audio') ? 'Audio' : 'Video';

export const mediaFormatForFormat = (
  format: Pick<AddMediaFormat, 'ext'>
): string => normalizeMediaQualityLabel(format.ext.replace(/^\.+/, '').toUpperCase()) || 'MEDIA';

export const mediaQualityForRow = (
  row: Pick<AddDownloadDraftRow, 'isMedia' | 'status' | 'formats' | 'selectedFormat'>
): string | undefined => {
  if (!row.isMedia || row.status !== 'ready' || row.selectedFormat === undefined) return undefined;
  const format = row.formats?.[row.selectedFormat];
  return format ? mediaQualityForFormat(format) : undefined;
};

export const commonMediaQualitiesForRows = (
  rows: ReadonlyArray<Pick<AddDownloadDraftRow, 'isMedia' | 'status' | 'formats'>>,
  mediaType?: MediaType,
  mediaFormat?: string
): string[] => {
  const readyMediaRows = rows.filter(row => row.isMedia && row.status === 'ready' && row.formats?.length);
  if (readyMediaRows.length < 1) return [];

  const matches = (format: AddMediaFormat) =>
    (!mediaType || mediaTypeForFormat(format) === mediaType)
    && (!mediaFormat || mediaFormatForFormat(format) === mediaFormat);

  const firstQualities = Array.from(new Set(
    readyMediaRows[0].formats!.filter(matches).map(mediaQualityForFormat)
  ));
  return firstQualities.filter(quality => readyMediaRows.every(row =>
    row.formats!.some(format => matches(format) && mediaQualityForFormat(format) === quality)
  ));
};

export const commonMediaFormatsForRows = (
  rows: ReadonlyArray<Pick<AddDownloadDraftRow, 'isMedia' | 'status' | 'formats'>>,
  mediaType: MediaType
): string[] => {
  const readyMediaRows = rows.filter(row => row.isMedia && row.status === 'ready' && row.formats?.length);
  if (readyMediaRows.length < 1) return [];

  const firstFormats = Array.from(new Set(
    readyMediaRows[0].formats!
      .filter(format => mediaTypeForFormat(format) === mediaType)
      .map(mediaFormatForFormat)
  ));
  return firstFormats.filter(mediaFormat =>
    readyMediaRows.every(row =>
      row.formats!.some(format =>
        mediaTypeForFormat(format) === mediaType && mediaFormatForFormat(format) === mediaFormat
      )
    )
    && commonMediaQualitiesForRows(readyMediaRows, mediaType, mediaFormat).length > 0
  );
};

export const selectExactMediaQuality = (
  rows: AddDownloadDraftRow[],
  selectedIds: ReadonlySet<string> | readonly string[],
  quality: string
): AddDownloadDraftRow[] => {
  const selected = selectedIds instanceof Set ? selectedIds : new Set(selectedIds);
  return rows.map(row => {
    if (!selected.has(row.id) || !row.isMedia || row.status !== 'ready' || !row.formats) return row;
    const selectedFormat = row.formats.findIndex(format => mediaQualityForFormat(format) === quality);
    if (selectedFormat === -1) return row;
    const format = row.formats[selectedFormat];
    return {
      ...row,
      selectedFormat,
      size: format.bytes ? format.detail : undefined,
      sizeBytes: format.bytes || undefined,
      file: mediaFileNameForSelectedFormat(row.file, {
        formats: row.formats,
        selectedFormat
      })
    };
  });
};

export const selectExactMediaSelection = (
  rows: AddDownloadDraftRow[],
  selectedIds: ReadonlySet<string> | readonly string[],
  selection: MediaSelection
): AddDownloadDraftRow[] => {
  const selected = selectedIds instanceof Set ? selectedIds : new Set(selectedIds);
  return rows.map(row => {
    if (!selected.has(row.id) || !row.isMedia || row.status !== 'ready' || !row.formats) return row;
    const selectedFormat = row.formats.findIndex(format =>
      mediaTypeForFormat(format) === selection.mediaType
      && mediaFormatForFormat(format) === selection.format
      && mediaQualityForFormat(format) === selection.quality
    );
    if (selectedFormat === -1) return row;
    const format = row.formats[selectedFormat];
    return {
      ...row,
      selectedFormat,
      size: format.bytes ? format.detail : undefined,
      sizeBytes: format.bytes || undefined,
      file: mediaFileNameForSelectedFormat(row.file, {
        formats: row.formats,
        selectedFormat
      })
    };
  });
};

export const mediaFileNameForSelectedFormat = (
  fileName: string,
  row: Pick<AddDownloadDraftRow, 'formats' | 'selectedFormat'>
): string => {
  const selectedFormat = row.selectedFormat === undefined
    ? undefined
    : row.formats?.[row.selectedFormat];
  if (!selectedFormat) return canonicalizeDownloadFileName(fileName);

  const cleanFileName = canonicalizeDownloadFileName(fileName);
  const selectedExt = selectedFormat.ext.replace(/^\.+/, '');
  if (!selectedExt) return cleanFileName;

  const lowerFileName = cleanFileName.toLowerCase();
  if (lowerFileName.endsWith(`.${selectedExt.toLowerCase()}`)) {
    return cleanFileName;
  }

  const lastDot = cleanFileName.lastIndexOf('.');
  const currentExt = lastDot > 0 ? cleanFileName.slice(lastDot + 1).toLowerCase() : '';
  const knownFormatExts = new Set(
    (row.formats || [])
      .map(format => format.ext.replace(/^\.+/, '').toLowerCase())
      .filter(Boolean)
  );
  const baseName = currentExt && knownFormatExts.has(currentExt)
    ? cleanFileName.slice(0, lastDot)
    : cleanFileName;

  return canonicalizeDownloadFileName(`${baseName}.${selectedExt}`);
};

export type MetadataSummaryState =
  | { type: 'empty' }
  | { type: 'none-selected' }
  | { type: 'invalid'; count: number }
  | { type: 'loading'; count: number }
  | { type: 'unsafe'; count: number }
  | { type: 'media-error'; count: number }
  | { type: 'all-error' }
  | { type: 'fallback'; ready: number; failed: number }
  | { type: 'ready'; count: number };

export const metadataSummaryState = (rows: AddDownloadDraftRow[]): MetadataSummaryState => {
  if (rows.length === 0) return { type: 'empty' };

  const selectedRows = rows.filter(row => row.selected !== false);
  if (selectedRows.length === 0) return { type: 'none-selected' };

  const invalid = selectedRows.filter(row => row.status === 'invalid').length;
  if (invalid > 0) return { type: 'invalid', count: invalid };

  const loading = selectedRows.filter(row => row.status === 'loading').length;
  if (loading > 0) return { type: 'loading', count: loading };

  const fallbackRows = selectedRows.filter(row => row.status === 'fallback'
    || (row.status === 'metadata-error'
      && (!row.isMedia || isYtDlpDefaultMediaFormatSelected(row))));
  const failed = selectedRows.filter(row => row.status === 'metadata-error' || row.status === 'fallback').length;
  const failedMedia = selectedRows.filter(row => row.status === 'metadata-error'
    && row.isMedia
    && !isYtDlpDefaultMediaFormatSelected(row)).length;
  const hasFallback = selectedRows.some(row => row.status === 'fallback'
    || isYtDlpDefaultMediaFormatSelected(row));
  const blocked = selectedRows.filter(row => row.metadataBlockedReason === 'unsafe-url').length;
  const ready = selectedRows.filter(row => row.status === 'ready').length;
  if (blocked > 0) return { type: 'unsafe', count: blocked };
  if (failedMedia > 0) return { type: 'media-error', count: failedMedia };
  if (failed === selectedRows.length && !hasFallback) return { type: 'all-error' };
  if (fallbackRows.length > 0) return { type: 'fallback', ready, failed: fallbackRows.length };
  return { type: 'ready', count: ready };
};

export const metadataSummaryMessage = (rows: AddDownloadDraftRow[]): string => {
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

  if (rows.length === 0) return i18n.t($ => $.addDownloads.pasteOneOrMore);

  const selectedRows = rows.filter(row => row.selected !== false);
  if (selectedRows.length === 0) return i18n.t($ => $.addDownloads.selectAtLeastOne);

  const invalid = selectedRows.filter(row => row.status === 'invalid').length;
  if (invalid > 0) {
    return pluralMessage(
      invalid,
      () => i18n.t($ => $.addDownloads.correctInvalidOne, { count: invalid }),
      () => i18n.t($ => $.addDownloads.correctInvalidFew, { count: invalid }),
      () => i18n.t($ => $.addDownloads.correctInvalidMany, { count: invalid })
    );
  }

  const loading = selectedRows.filter(row => row.status === 'loading').length;
  if (loading > 0) {
    return pluralMessage(
      loading,
      () => i18n.t($ => $.addDownloads.waitingForMetadataOne, { count: loading }),
      () => i18n.t($ => $.addDownloads.waitingForMetadataFew, { count: loading }),
      () => i18n.t($ => $.addDownloads.waitingForMetadataMany, { count: loading })
    );
  }

  const fallbackRows = selectedRows.filter(row => row.status === 'fallback'
    || (row.status === 'metadata-error'
      && (!row.isMedia || isYtDlpDefaultMediaFormatSelected(row))));
  const failed = selectedRows.filter(row => row.status === 'metadata-error' || row.status === 'fallback').length;
  const failedMedia = selectedRows.filter(row => row.status === 'metadata-error'
    && row.isMedia
    && !isYtDlpDefaultMediaFormatSelected(row)).length;
  const hasFallback = selectedRows.some(row => row.status === 'fallback'
    || isYtDlpDefaultMediaFormatSelected(row));
  const blocked = selectedRows.filter(row => row.metadataBlockedReason === 'unsafe-url').length;
  const ready = selectedRows.filter(row => row.status === 'ready').length;
  if (blocked > 0) {
    return pluralMessage(
      blocked,
      () => i18n.t($ => $.addDownloads.removeUnsafeOne, { count: blocked }),
      () => i18n.t($ => $.addDownloads.removeUnsafeFew, { count: blocked }),
      () => i18n.t($ => $.addDownloads.removeUnsafeMany, { count: blocked })
    );
  }
  if (failedMedia > 0) {
    return pluralMessage(
      failedMedia,
      () => i18n.t($ => $.addDownloads.mediaMetadataUnavailableSummaryOne, { count: failedMedia }),
      () => i18n.t($ => $.addDownloads.mediaMetadataUnavailableSummaryFew, { count: failedMedia }),
      () => i18n.t($ => $.addDownloads.mediaMetadataUnavailableSummaryMany, { count: failedMedia })
    );
  }
  if (failed === selectedRows.length && !hasFallback) {
    return i18n.t($ => $.addDownloads.metadataUnavailableFallback);
  }
  if (fallbackRows.length > 0) {
    return pluralMessage(
      ready,
      () => i18n.t($ => $.addDownloads.fallbackReadyOne, { ready, failed: fallbackRows.length }),
      () => i18n.t($ => $.addDownloads.fallbackReadyFew, { ready, failed: fallbackRows.length }),
      () => i18n.t($ => $.addDownloads.fallbackReadyMany, { ready, failed: fallbackRows.length })
    );
  }
  return pluralMessage(
    ready,
    () => i18n.t($ => $.addDownloads.readyToAddOne, { count: ready }),
    () => i18n.t($ => $.addDownloads.readyToAddFew, { count: ready }),
    () => i18n.t($ => $.addDownloads.readyToAddMany, { count: ready })
  );
};
