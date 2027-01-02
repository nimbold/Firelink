import { create } from 'zustand';
import { persist, createJSONStorage, StateStorage, subscribeWithSelector } from 'zustand/middleware';
import { invokeCommand as invoke } from '../ipc';
import { info } from '../utils/logger';
import type { ActiveView } from '../bindings/ActiveView';
import type { AppFontSize } from '../bindings/AppFontSize';
import type { DownloadCategoryRule } from '../bindings/DownloadCategoryRule';
import type { FontFamily } from '../bindings/FontFamily';
import type { ListRowDensity } from '../bindings/ListRowDensity';
import type { MacOsVisibilityMode } from '../bindings/MacOsVisibilityMode';
import type { MediaCookieSource } from '../bindings/MediaCookieSource';
import type { PostQueueAction } from '../bindings/PostQueueAction';
import type { PersistedSettings } from '../bindings/PersistedSettings';
import type { PairingTokenHydration } from '../bindings/PairingTokenHydration';
import type { ProxyMode } from '../bindings/ProxyMode';
import type { SchedulerSettings } from '../bindings/SchedulerSettings';
import type { SettingsTab } from '../bindings/SettingsTab';
import type { SiteLogin } from '../bindings/SiteLogin';
import type { Theme } from '../bindings/Theme';
import type { WindowControlStyle } from '../bindings/WindowControlStyle';
import {
  DEFAULT_CATEGORY_SUBFOLDERS,
  normalizeCategorySubfolder,
  normalizeDownloadLocationSettings
} from '../utils/downloadLocations';
import {
  applyCategoryExtensions,
  createCustomCategoryId,
  createDefaultDownloadCategories,
  effectiveBuiltInDefaultExtensions,
  MAX_CUSTOM_CATEGORIES,
  normalizeCategoryName,
  projectCategoryMaps,
  restoreOrphanedBuiltInExtensions,
  sanitizeCategorySubfolderSuggestion,
  sanitizeDownloadCategories,
  type CategoryColorId,
  type CategoryIconId,
} from '../utils/downloadCategories';
import {
  DEFAULT_TORRENT_MAX_OPEN_FILES,
  MAX_TORRENT_MAX_OPEN_FILES,
  MIN_TORRENT_MAX_OPEN_FILES,
  DEFAULT_TORRENT_DHT_MESSAGE_TIMEOUT,
  DEFAULT_TORRENT_MAX_CONCURRENT_SEEDS,
  normalizeSpeedLimitForBackend,
  normalizeTorrentDhtMessageTimeout,
  normalizeTorrentMaxOpenFiles
} from '../utils/downloads';
import i18n from '../i18n';
import { isAppLocalePreference, type AppLocalePreference } from '../i18n/locales';
import {
  DEFAULT_CALENDAR_PREFERENCE,
  isCalendarPreference,
  type CalendarPreference
} from '../utils/dateTime';
import type { MainWindowSize } from '../bindings/MainWindowSize';
import type { LoginStartStatus } from '../bindings/LoginStartStatus';
import type { MediaDefaults } from '../bindings/MediaDefaults';
import { normalizeMainWindowSize } from '../utils/mainWindowState';

let settingsQueue: Promise<void> = Promise.resolve();
let latestSettingsPersistenceWrite: Promise<void> = Promise.resolve();
let globalSpeedLimitOperationQueue: Promise<void> = Promise.resolve();
let torrentMaxOpenFilesQueue: Promise<void> = Promise.resolve();
let torrentOverallUploadLimitQueue: Promise<void> = Promise.resolve();
let pairingTokenHydrationRequest: Promise<PairingTokenHydration> | null = null;
let startAtLoginOperationQueue: Promise<void> = Promise.resolve();
let startAtLoginSyncRequest: Promise<LoginStartStatus> | null = null;
let shouldPersistLegacyFoldersFallback = false;
const settingsPersistenceErrorListeners = new Set<() => void>();
let settingsPersistenceFailed = false;
const DEFAULT_SCHEDULER_QUEUE_ID = '00000000-0000-0000-0000-000000000001';
const LEGACY_FOLDERS_COLLAPSED_KEY = 'firelink-folders-collapsed';
export const DEFAULT_SPEED_LIMIT_PRESET_VALUES = [1, 5, 10];

const readLegacyFoldersCollapsed = (): boolean | undefined => {
  if (typeof window === 'undefined') return undefined;
  try {
    const value = window.localStorage.getItem(LEGACY_FOLDERS_COLLAPSED_KEY);
    return value === null ? undefined : value === 'true';
  } catch {
    return undefined;
  }
};

const initialFoldersCollapsed = readLegacyFoldersCollapsed() ?? false;

export class SettingsPersistenceError extends Error {
  constructor(readonly reportedToListeners: boolean) {
    super('Settings could not be saved to the database');
    this.name = 'SettingsPersistenceError';
  }
}

export const subscribeToSettingsPersistenceErrors = (listener: () => void): (() => void) => {
  settingsPersistenceErrorListeners.add(listener);
  if (settingsPersistenceFailed) listener();
  return () => settingsPersistenceErrorListeners.delete(listener);
};

const enqueueSettingsTask = <T>(task: () => Promise<T>): Promise<T> => {
  const result = settingsQueue.then(task, task);
  settingsQueue = result.then(() => undefined, () => undefined);
  return result;
};

const enqueueGlobalSpeedLimitOperation = <T>(operation: () => Promise<T>): Promise<T> => {
  const result = globalSpeedLimitOperationQueue.then(operation, operation);
  globalSpeedLimitOperationQueue = result.then(() => undefined, () => undefined);
  return result;
};

const requestPairingTokenHydration = (): Promise<PairingTokenHydration> => {
  if (!pairingTokenHydrationRequest) {
    pairingTokenHydrationRequest = invoke('hydrate_extension_pairing_token')
      .finally(() => {
        pairingTokenHydrationRequest = null;
      });
  }
  return pairingTokenHydrationRequest;
};

const enqueueStartAtLoginOperation = <T>(operation: () => Promise<T>): Promise<T> => {
  const result = startAtLoginOperationQueue.then(operation, operation);
  startAtLoginOperationQueue = result.then(() => undefined, () => undefined);
  return result;
};

export const runSettingsPersistenceTransaction = <T>(
  operation: () => Promise<T>
): Promise<T> => enqueueSettingsTask(operation);

export const waitForSettingsPersistence = (): Promise<void> => settingsQueue;

export const flushSettingsPersistence = async (
  options: { allowReadOnlyExit?: boolean } = {}
): Promise<void> => {
  while (true) {
    const latestWrite = latestSettingsPersistenceWrite;
    const queues = [
      settingsQueue,
      globalSpeedLimitOperationQueue,
      torrentOverallUploadLimitQueue,
      torrentMaxOpenFilesQueue,
      startAtLoginOperationQueue
    ] as const;
    // A failed initial load leaves settings read-only. The error listener
    // reports this, but there is no writable snapshot to retry on quit.
    const readOnlyExit = options.allowReadOnlyExit && settingsLoadFailed;
    await Promise.all([readOnlyExit ? latestWrite.catch(() => undefined) : latestWrite, ...queues]);
    if (
      latestWrite === latestSettingsPersistenceWrite
      && queues[0] === settingsQueue
      && queues[1] === globalSpeedLimitOperationQueue
      && queues[2] === torrentOverallUploadLimitQueue
      && queues[3] === torrentMaxOpenFilesQueue
      && queues[4] === startAtLoginOperationQueue
    ) return;
  }
};

const notifySettingsPersistenceError = (): boolean => {
  if (settingsPersistenceFailed) return false;
  settingsPersistenceFailed = true;
  for (const listener of settingsPersistenceErrorListeners) {
    try {
      listener();
    } catch (error) {
      console.error('Settings persistence error listener failed', error);
    }
  }
  return settingsPersistenceErrorListeners.size > 0;
};

const THEME_VALUES = ['system', 'light', 'dark', 'dracula', 'nord'] as const;
const FONT_FAMILY_VALUES = [
  'system',
  'inter',
  'outfit',
  'vazirmatn',
  'noto-sans-hebrew',
  'noto-sans-sc',
  'roboto',
  'serif',
  'monospace',
] as const;
const WINDOW_CONTROL_STYLE_VALUES = ['auto', 'macos', 'windows', 'gnome', 'minimal'] as const;
const APP_FONT_SIZE_VALUES = ['small', 'standard', 'large'] as const;
const LIST_ROW_DENSITY_VALUES = ['compact', 'standard', 'relaxed'] as const;
const MACOS_VISIBILITY_MODE_VALUES = ['both', 'dock', 'menuBar'] as const;
const SIDEBAR_POSITION_VALUES = ['auto', 'left', 'right'] as const;
const PROXY_MODE_VALUES = ['none', 'system', 'custom'] as const;
const MEDIA_COOKIE_SOURCE_VALUES = [
  'none', 'safari', 'chrome', 'chromium', 'firefox', 'edge', 'brave', 'opera', 'vivaldi', 'whale'
] as const;
const SETTINGS_TAB_VALUES = [
  'downloads', 'lookandfeel', 'network', 'locations', 'sitelogins', 'power', 'engine', 'integrations', 'about'
] as const;
const POST_QUEUE_ACTION_VALUES = ['none', 'sleep', 'restart', 'shutdown'] as const;

type PersistedSettingsSnapshot = PersistedSettings & {
  language: AppLocalePreference;
  keychainPromptDismissed: boolean;
  keychainAccessVersion: string;
};

const clampSettingInteger = (
  value: unknown,
  minimum: number,
  maximum: number,
  fallback: number
) => {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(numeric)));
};

export const DEFAULT_MEDIA_DEFAULTS: MediaDefaults = {
  preferredQuality: 'best',
  preferredVideoContainer: 'mkv',
  preferredAudioFormat: 'm4a',
  subtitleMode: 'none',
  subtitleFormat: 'srt',
  subtitleLangs: [],
  includeAutoSubtitles: false,
  embedMetadata: false,
  embedThumbnail: false,
  embedChapters: false,
  sponsorBlock: 'off',
  strictSegments: false,
  hlsUseMpegtsLive: true,
};

const MEDIA_QUALITY_VALUES = ['best', '2160p', '1440p', '1080p', '720p', '480p', '360p', 'audio'] as const;
const MEDIA_VIDEO_CONTAINER_VALUES = ['mkv', 'mp4', 'webm'] as const;
const MEDIA_AUDIO_FORMAT_VALUES = ['m4a', 'mp3', 'opus'] as const;
const MEDIA_SUBTITLE_MODE_VALUES = ['none', 'embed', 'sidecar', 'only'] as const;
const MEDIA_SUBTITLE_FORMAT_VALUES = ['srt', 'vtt', 'original'] as const;
const SPONSOR_BLOCK_MODE_VALUES = ['off', 'mark', 'remove'] as const;

export const sanitizeMediaDefaults = (value: unknown): MediaDefaults => {
  if (!isRecord(value)) return { ...DEFAULT_MEDIA_DEFAULTS, subtitleLangs: [] };
  const rawLangs = Array.isArray(value.subtitleLangs)
    ? value.subtitleLangs
        .filter((item): item is string => typeof item === 'string')
        .map(item => item.trim())
        .filter(item => (
          /^[A-Za-z][A-Za-z0-9_-]{0,23}$/.test(item)
          && item.toLowerCase() !== 'live_chat'
          && item.toLowerCase() !== 'all'
        ))
    : [];
  const subtitleLangs = Array.from(new Set(rawLangs)).slice(0, 10);
  return {
    preferredQuality: isAllowedSetting(MEDIA_QUALITY_VALUES, value.preferredQuality)
      ? value.preferredQuality
      : DEFAULT_MEDIA_DEFAULTS.preferredQuality,
    preferredVideoContainer: isAllowedSetting(MEDIA_VIDEO_CONTAINER_VALUES, value.preferredVideoContainer)
      ? value.preferredVideoContainer
      : DEFAULT_MEDIA_DEFAULTS.preferredVideoContainer,
    preferredAudioFormat: isAllowedSetting(MEDIA_AUDIO_FORMAT_VALUES, value.preferredAudioFormat)
      ? value.preferredAudioFormat
      : DEFAULT_MEDIA_DEFAULTS.preferredAudioFormat,
    subtitleMode: isAllowedSetting(MEDIA_SUBTITLE_MODE_VALUES, value.subtitleMode)
      ? value.subtitleMode
      : DEFAULT_MEDIA_DEFAULTS.subtitleMode,
    subtitleFormat: isAllowedSetting(MEDIA_SUBTITLE_FORMAT_VALUES, value.subtitleFormat)
      ? value.subtitleFormat
      : DEFAULT_MEDIA_DEFAULTS.subtitleFormat,
    subtitleLangs,
    includeAutoSubtitles: persistedBoolean(value.includeAutoSubtitles, false),
    embedMetadata: persistedBoolean(value.embedMetadata, false),
    embedThumbnail: persistedBoolean(value.embedThumbnail, false),
    embedChapters: persistedBoolean(value.embedChapters, false),
    sponsorBlock: isAllowedSetting(SPONSOR_BLOCK_MODE_VALUES, value.sponsorBlock)
      ? value.sponsorBlock
      : DEFAULT_MEDIA_DEFAULTS.sponsorBlock,
    strictSegments: persistedBoolean(value.strictSegments, false),
    hlsUseMpegtsLive: persistedBoolean(value.hlsUseMpegtsLive, true),
  };
};

const isAllowedSetting = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && values.includes(value as T);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const sanitizeSiteLogins = (value: unknown): SiteLogin[] => {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).filter((login): login is SiteLogin =>
    typeof login.id === 'string'
      && typeof login.urlPattern === 'string'
      && typeof login.username === 'string'
  );
};

const resolvePersistedMacOsVisibilityMode = (
  persisted: Partial<SettingsState>,
  fallback: MacOsVisibilityMode
): MacOsVisibilityMode => {
  if (Object.prototype.hasOwnProperty.call(persisted, 'macOsVisibilityMode')) {
    return isAllowedSetting(MACOS_VISIBILITY_MODE_VALUES, persisted.macOsVisibilityMode)
      ? persisted.macOsVisibilityMode
      : fallback;
  }
  if (persisted.showMenuBarIcon === false && persisted.hideDockIconWhenClosed !== true) {
    return 'dock';
  }
  return fallback;
};

const persistedBoolean = (value: unknown, fallback: boolean) =>
  typeof value === 'boolean' ? value : fallback;

const persistedString = (value: unknown, fallback: string): string =>
  typeof value === 'string' ? value : fallback;

const sanitizeMediaCookieBrowserProfiles = (value: unknown): Record<string, string> => {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([browser, profile]) => {
    if (
      browser === 'none'
      || !isAllowedSetting(MEDIA_COOKIE_SOURCE_VALUES, browser)
      || typeof profile !== 'string'
      || !profile.trim()
    ) return [];
    return [[browser, profile.trim()]];
  }));
};

const sanitizeSchedulerActiveDownloadIds = (
  value: unknown,
  fallback: string[]
): string[] => Array.isArray(value)
  ? value.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
  : fallback;

const persistedFiniteInteger = (
  value: unknown,
  minimum: number,
  maximum: number,
  fallback: number
): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return fallback;
  }
  return value >= minimum && value <= maximum ? value : fallback;
};

let settingsReadGeneration = 0;
let settingsReadPending = false;
let settingsLoadFailed = false;

const isTauriRuntime = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const tauriStorage: StateStorage = {
  getItem: async (name: string): Promise<string | null> => {
    if (name === 'firelink-settings') {
      const generation = ++settingsReadGeneration;
      settingsReadPending = isTauriRuntime();
      try {
        const result = await invoke('db_load_settings');
        if (result != null) {
          // Parse here so malformed storage completes hydration in read-only
          // mode instead of leaving onFinishHydration subscribers waiting.
          const stored: unknown = JSON.parse(result);
          if (!stored || typeof stored !== 'object' || !('state' in stored)
            || !stored.state || typeof stored.state !== 'object' || Array.isArray(stored.state)) {
            throw new Error('Invalid settings document');
          }
        }
        if (generation === settingsReadGeneration) {
          if (settingsLoadFailed) {
            latestSettingsPersistenceWrite = Promise.resolve();
            settingsPersistenceFailed = false;
          }
          settingsLoadFailed = false;
        }
        return result;
      } catch {
        if (generation === settingsReadGeneration && isTauriRuntime()) {
          settingsLoadFailed = true;
          notifySettingsPersistenceError();
        }
        console.error('Failed to load settings from DB');
      } finally {
        if (generation === settingsReadGeneration) settingsReadPending = false;
      }
    }
    return null;
  },
  setItem: async (name: string, value: string): Promise<void> => {
    if (name === 'firelink-settings') {
      const generation = settingsReadGeneration;
      const blocked = settingsLoadFailed || settingsReadPending;
      const write = enqueueSettingsTask(async () => {
        if (blocked || settingsLoadFailed || generation !== settingsReadGeneration) {
          throw new SettingsPersistenceError(notifySettingsPersistenceError());
        }
        try {
          await invoke('db_save_settings', { data: value });
          settingsPersistenceFailed = false;
        } catch {
          console.error('Failed to save settings to DB');
          const reportedToListeners = notifySettingsPersistenceError();
          throw new SettingsPersistenceError(reportedToListeners);
        }
      });
      latestSettingsPersistenceWrite = write;
      // Zustand does not await storage writes. Keep the rejection observable to
      // explicit callers while preventing an unhandled rejection for ordinary
      // settings updates, which report through the persistence error listener.
      await write.catch(() => undefined);
    }
  },
  removeItem: async (_name: string): Promise<void> => {
    // no-op for now
  },
};

/**
 * Keychain identifier for the browser-extension pairing token. The token is an
 * HMAC shared secret and is therefore persisted via the OS keychain rather
 * than the user-data database. Legacy plaintext values are migrated into the
 * Keychain before being removed from persisted settings. Portable mode is the
 * explicit exception: its pairing token is persisted with the portable folder
 * so extension pairing follows that folder.
 */
export type {
  ActiveView,
  AppFontSize,
  FontFamily,
  CalendarPreference,
  ListRowDensity,
  MediaCookieSource,
  PostQueueAction,
  ProxyMode,
  SchedulerSettings,
  SettingsTab,
  SiteLogin,
  Theme,
  WindowControlStyle
};

export type StartAtLoginSyncState = 'idle' | 'syncing' | 'ready' | 'error';

export type SidebarPosition = 'auto' | 'left' | 'right';

export interface SettingsState {
  theme: Theme;
  fontFamily: FontFamily;
  windowControlStyle: WindowControlStyle;
  calendarPreference: CalendarPreference;
  language: AppLocalePreference;
  baseDownloadFolder: string;
  categorySubfoldersEnabled: boolean;
  categorySubfolders: Record<string, string>;
  categoryDirectoryOverrides: Record<string, string>;
  downloadCategories: DownloadCategoryRule[];
  rememberLastUsedDownloadDirectory: boolean;
  /** Session-only path selected in the Add window; intentionally not persisted. */
  lastUsedDownloadDirectory: string | null;
  approvedDownloadRoots: string[];
  maxConcurrentDownloads: number;
  globalSpeedLimit: string;
  torrentOverallUploadLimit: string;
  speedLimitPresetValues: number[];
  logsEnabled: boolean;
  isSidebarVisible: boolean;
  isFoldersCollapsed: boolean;
  sidebarPosition: SidebarPosition;
  mainWindowSize: MainWindowSize | null;
  activeView: ActiveView;
  activeSettingsTab: SettingsTab;
  scheduler: SchedulerSettings;
  schedulerRunning: boolean;
  schedulerActiveDownloadIds: string[];
  schedulerLastStartKey: string;
  schedulerTriggeredStartKey: string;
  schedulerLastStopKey: string;
  lastCustomSpeedLimitKiB: number;
  lastCustomSpeedLimitUnit: string;

  // Replicated SwiftUI App Settings
  perServerConnections: number;
  maxAutomaticRetries: number;
  minimumNormalDownloadSpeedKiB: number;
  retryNotFoundErrors: boolean;
  adaptiveMirrorSelection: boolean;
  showNotifications: boolean;
  playCompletionSound: boolean;
  autoAddClipboardLinks: boolean;
  autoStartDownloads: boolean;
  appFontSize: AppFontSize;
  listRowDensity: ListRowDensity;
  showDockBadge: boolean;
  /** Forces the App-level badge effect to run for every toggle request. */
  dockBadgeSyncVersion: number;
  showMenuBarIcon: boolean;
  hideDockIconWhenClosed: boolean;
  macOsVisibilityMode: MacOsVisibilityMode;
  /** Session-only OS-backed startup state; intentionally not persisted. */
  startAtLogin: boolean;
  startAtLoginSupported: boolean;
  startAtLoginRequiresApproval: boolean;
  startAtLoginSyncState: StartAtLoginSyncState;
  proxyMode: ProxyMode;
  proxyHost: string;
  proxyPort: number;
  proxyBypass: string;
  torrentEnableDht: boolean;
  torrentEnableDht6: boolean;
  torrentEnablePex: boolean;
  torrentEnableLpd: boolean;
  torrentMaxOpenFiles: number;
  torrentDhtMessageTimeout: number;
  torrentSeparateSeedSlots: boolean;
  torrentMaxConcurrentSeeds: number;
  torrentIpv6Enabled: boolean;
  torrentListenPort: string;
  torrentDhtListenPort: string;
  torrentExternalIp: string;
  torrentDhtEntryPoint: string;
  torrentDhtEntryPoint6: string;
  torrentDhtListenAddr6: string;
  torrentLpdInterface: string;
  torrentPeerIdPrefix: string;
  torrentPeerAgent: string;
  torrentBindAddress: string;
  aria2DiskCache: string;
  customUserAgent: string;
  askWhereToSaveEachFile: boolean;
  preventsSleepWhileDownloading: boolean;
  preventsDisplaySleepWhileDownloading: boolean;
  mediaCookieSource: MediaCookieSource;
  mediaCookieBrowserProfiles: Record<string, string>;
  mediaCookieFile: string;
  mediaDefaults: MediaDefaults;
  externalHandoffApiEnabled: boolean;
  siteLogins: SiteLogin[];
  extensionPairingToken: string;
  isPairingTokenPersistent: boolean;
  keychainAccessGranted: boolean;
  keychainAccessVersion: string;
  keychainAccessReady: boolean;
  keychainPromptDismissed: boolean;
  autoCheckUpdates: boolean;
  showKeychainModal: boolean;

  setTheme: (theme: Theme) => void;
  setFontFamily: (fontFamily: FontFamily) => void;
  setWindowControlStyle: (style: WindowControlStyle) => void;
  setCalendarPreference: (calendarPreference: CalendarPreference) => void;
  setLanguage: (language: AppLocalePreference) => void;
  setBaseDownloadFolder: (path: string) => void;
  approveDownloadRoot: (path: string) => Promise<string>;
  setMaxConcurrentDownloads: (count: number) => void;
  setGlobalSpeedLimit: (limit: string) => Promise<void>;
  toggleQuickSpeedLimit: () => Promise<boolean>;
  saveGlobalSpeedLimitSettings: (
    limit: string,
    lastCustomSpeedLimitKiB: number,
    lastCustomSpeedLimitUnit: string
  ) => Promise<void>;
  setTorrentOverallUploadLimit: (limit: string) => Promise<void>;
  setSpeedLimitPresetValues: (values: number[]) => void;
  setLogsEnabled: (enabled: boolean) => void;
  setSidebarPosition: (position: SidebarPosition) => void;
  setFoldersCollapsed: (collapsed: boolean) => void;
  toggleFoldersCollapsed: () => void;
  setMainWindowSize: (size: MainWindowSize) => void;
  setActiveView: (view: ActiveView) => void;
  setActiveSettingsTab: (tab: SettingsTab) => void;
  setScheduler: (settings: SchedulerSettings) => void;
  setSchedulerRunning: (running: boolean) => void;
  setSchedulerActiveDownloadIds: (ids: string[]) => void;
  persistSchedulerTracking: (ids: string[], running?: boolean) => Promise<void>;
  setSchedulerLastStartKey: (key: string) => void;
  setSchedulerLastStopKey: (key: string) => void;
  setLastCustomSpeedLimitKiB: (limit: number) => void;
  setLastCustomSpeedLimitUnit: (unit: string) => void;
  toggleSidebar: () => void;

  setPerServerConnections: (count: number) => void;
  setMaxAutomaticRetries: (count: number) => void;
  setMinimumNormalDownloadSpeedKiB: (speed: number) => void;
  setRetryNotFoundErrors: (enabled: boolean) => void;
  setAdaptiveMirrorSelection: (enabled: boolean) => void;
  setShowNotifications: (show: boolean) => void;
  setPlayCompletionSound: (play: boolean) => void;
  setAutoAddClipboardLinks: (enabled: boolean) => void;
  setAutoStartDownloads: (enabled: boolean) => void;
  setAppFontSize: (size: AppFontSize) => void;
  setListRowDensity: (density: ListRowDensity) => void;
  setShowDockBadge: (show: boolean) => void;
  setShowMenuBarIcon: (show: boolean) => void;
  setHideDockIconWhenClosed: (hide: boolean) => void;
  setMacOsVisibilityMode: (mode: MacOsVisibilityMode) => void;
  syncStartAtLogin: () => Promise<LoginStartStatus>;
  setStartAtLogin: (enabled: boolean) => Promise<LoginStartStatus>;
  openLoginItemsSettings: () => Promise<void>;
  setProxyMode: (mode: ProxyMode) => void;
  setProxyHost: (host: string) => void;
  setProxyPort: (port: number) => void;
  setProxyBypass: (bypass: string) => void;
  setTorrentEnableDht: (enabled: boolean) => void;
  setTorrentEnableDht6: (enabled: boolean) => void;
  setTorrentEnablePex: (enabled: boolean) => void;
  setTorrentEnableLpd: (enabled: boolean) => void;
  setTorrentMaxOpenFiles: (value: number) => Promise<void>;
  setTorrentDhtMessageTimeout: (value: number) => void;
  setTorrentSeparateSeedSlots: (enabled: boolean) => void;
  setTorrentMaxConcurrentSeeds: (value: number) => void;
  setTorrentIpv6Enabled: (enabled: boolean) => void;
  setTorrentListenPort: (value: string) => void;
  setTorrentDhtListenPort: (value: string) => void;
  setTorrentExternalIp: (value: string) => void;
  setTorrentDhtEntryPoint: (value: string) => void;
  setTorrentDhtEntryPoint6: (value: string) => void;
  setTorrentDhtListenAddr6: (value: string) => void;
  setTorrentLpdInterface: (value: string) => void;
  setTorrentPeerIdPrefix: (value: string) => void;
  setTorrentPeerAgent: (value: string) => void;
  setTorrentBindAddress: (value: string) => boolean;
  setAria2DiskCache: (value: string) => void;
  setCustomUserAgent: (userAgent: string) => void;
  setAskWhereToSaveEachFile: (ask: boolean) => void;
  setPreventsSleepWhileDownloading: (prevent: boolean) => void;
  setPreventsDisplaySleepWhileDownloading: (prevent: boolean) => void;
  setMediaCookieSource: (source: MediaCookieSource) => void;
  setMediaCookieBrowserProfile: (browser: MediaCookieSource, profile: string) => void;
  setMediaCookieFile: (path: string) => void;
  setMediaDefaults: (defaults: Partial<MediaDefaults>) => void;
  setExternalHandoffApiEnabled: (enabled: boolean) => void;
  setRememberLastUsedDownloadDirectory: (enabled: boolean) => void;
  setLastUsedDownloadDirectory: (path: string) => void;
  setCategorySubfoldersEnabled: (enabled: boolean) => void;
  setCategorySubfolder: (category: string, subfolder: string) => void;
  setCategoryDirectoryOverride: (category: string, path?: string) => void;
  addCustomCategory: (draft: {
    name: string;
    extensions: string[];
    subfolder: string;
    directoryOverride?: string;
    icon?: CategoryIconId;
    color?: CategoryColorId;
  }) => DownloadCategoryRule | null;
  updateCategory: (categoryId: string, patch: {
    name?: string;
    extensions?: string[];
    subfolder?: string;
    directoryOverride?: string | null;
    icon?: CategoryIconId;
    color?: CategoryColorId;
  }) => boolean;
  removeCustomCategory: (categoryId: string) => boolean;
  resetBuiltInCategory: (categoryId: string) => boolean;
  resetCategoryLocations: (options?: { keepCustomCategories?: boolean }) => void;
  addSiteLogin: (login: SiteLogin) => void;
  removeSiteLogin: (id: string) => void;
  regeneratePairingToken: () => Promise<void>;
  setAutoCheckUpdates: (autoCheckUpdates: boolean) => void;
  hydratePairingToken: (isCurrent?: () => boolean) => Promise<boolean>;
  setShowKeychainModal: (show: boolean) => void;
  setKeychainAccessReady: (ready: boolean) => void;
  dismissKeychainPrompt: (version?: string) => void;
  hydrateSessionPairingToken: (isCurrent?: () => boolean) => Promise<void>;
}

export const useSettingsStore = create<SettingsState>()(
  subscribeWithSelector(
    persist(
      (set, get) => ({
      theme: 'system',
      fontFamily: 'system',
      windowControlStyle: 'auto',
      calendarPreference: DEFAULT_CALENDAR_PREFERENCE,
      language: 'system',
      baseDownloadFolder: '~/Downloads',
      categorySubfoldersEnabled: true,
      categorySubfolders: { ...DEFAULT_CATEGORY_SUBFOLDERS },
      categoryDirectoryOverrides: {},
      downloadCategories: createDefaultDownloadCategories(),
      rememberLastUsedDownloadDirectory: false,
      lastUsedDownloadDirectory: null,
      approvedDownloadRoots: [],
      maxConcurrentDownloads: 3,
      globalSpeedLimit: '',
      torrentOverallUploadLimit: '',
      speedLimitPresetValues: DEFAULT_SPEED_LIMIT_PRESET_VALUES,
      logsEnabled: false,
      activeView: 'downloads',
      activeSettingsTab: 'downloads',
      isSidebarVisible: true,
      isFoldersCollapsed: initialFoldersCollapsed,
      mainWindowSize: null,
      sidebarPosition: 'auto',
      scheduler: {
        enabled: false,
        startTime: '00:00',
        stopTimeEnabled: false,
        stopTime: '08:00',
        everyday: true,
        selectedDays: [0, 1, 2, 3, 4, 5, 6],
        selectedQueueIds: [DEFAULT_SCHEDULER_QUEUE_ID],
        postQueueAction: 'none'
      },
      schedulerRunning: false,
      schedulerActiveDownloadIds: [],
      schedulerLastStartKey: '',
      schedulerTriggeredStartKey: '',
      schedulerLastStopKey: '',
      lastCustomSpeedLimitKiB: 1024,
      lastCustomSpeedLimitUnit: 'MB/s',

      // Replicated SwiftUI defaults
      perServerConnections: 16,
      maxAutomaticRetries: 3,
      minimumNormalDownloadSpeedKiB: 0,
      retryNotFoundErrors: false,
      adaptiveMirrorSelection: false,
      showNotifications: true,
      playCompletionSound: false,
      autoAddClipboardLinks: false,
      autoStartDownloads: false,
      appFontSize: 'standard',
      listRowDensity: 'standard',
      showDockBadge: true,
      dockBadgeSyncVersion: 0,
      showMenuBarIcon: true,
      hideDockIconWhenClosed: false,
      macOsVisibilityMode: 'both',
      startAtLogin: false,
      startAtLoginSupported: true,
      startAtLoginRequiresApproval: false,
      startAtLoginSyncState: 'idle',
      proxyMode: 'none',
      proxyHost: '',
      proxyPort: 8080,
      proxyBypass: '',
      torrentEnableDht: true,
      torrentEnableDht6: true,
      torrentEnablePex: true,
      torrentEnableLpd: true,
      torrentMaxOpenFiles: DEFAULT_TORRENT_MAX_OPEN_FILES,
      torrentDhtMessageTimeout: DEFAULT_TORRENT_DHT_MESSAGE_TIMEOUT,
      torrentSeparateSeedSlots: true,
      torrentMaxConcurrentSeeds: DEFAULT_TORRENT_MAX_CONCURRENT_SEEDS,
      torrentIpv6Enabled: true,
      torrentListenPort: '',
      torrentDhtListenPort: '',
      torrentExternalIp: '',
      torrentDhtEntryPoint: '',
      torrentDhtEntryPoint6: '',
      torrentDhtListenAddr6: '',
      torrentLpdInterface: '',
      torrentPeerIdPrefix: '',
      torrentPeerAgent: '',
      torrentBindAddress: '',
      aria2DiskCache: '64M',
      customUserAgent: '',
      askWhereToSaveEachFile: false,
      preventsSleepWhileDownloading: true,
      preventsDisplaySleepWhileDownloading: false,
      mediaCookieSource: 'none',
      mediaCookieBrowserProfiles: {},
      mediaCookieFile: '',
      mediaDefaults: { ...DEFAULT_MEDIA_DEFAULTS, subtitleLangs: [] },
      externalHandoffApiEnabled: false,
      siteLogins: [],
      extensionPairingToken: '',
      isPairingTokenPersistent: false,
      keychainAccessGranted: false,
      keychainAccessVersion: '',
      keychainAccessReady: false,
      keychainPromptDismissed: false,
      autoCheckUpdates: true,
      showKeychainModal: false,

      setTheme: (theme) => {
        const safe = isAllowedSetting(THEME_VALUES, theme) ? theme : 'system';
        info('Settings updated: theme');
        set({ theme: safe });
      },
      setFontFamily: (fontFamily) => {
        const safe = isAllowedSetting(FONT_FAMILY_VALUES, fontFamily) ? fontFamily : 'system';
        info('Settings updated: fontFamily');
        set({ fontFamily: safe });
      },
      setWindowControlStyle: (windowControlStyle) => {
        const safe = isAllowedSetting(WINDOW_CONTROL_STYLE_VALUES, windowControlStyle) ? windowControlStyle : 'auto';
        info('Settings updated: windowControlStyle');
        set({ windowControlStyle: safe });
      },
      setCalendarPreference: (calendarPreference) => {
        const safe = isCalendarPreference(calendarPreference) ? calendarPreference : DEFAULT_CALENDAR_PREFERENCE;
        info('Settings updated: calendarPreference');
        set({ calendarPreference: safe });
      },
      setLanguage: (language) => {
        const safe = isAppLocalePreference(language) ? language : 'system';
        info('Settings updated: language');
        set({ language: safe });
      },
      setBaseDownloadFolder: (path) => {
        info('Settings updated: baseDownloadFolder');
        set({ baseDownloadFolder: path });
      },
      approveDownloadRoot: async (path) => {
        const approvedPath = await invoke('approve_download_root', { path });
        set(state => ({
          approvedDownloadRoots: state.approvedDownloadRoots.includes(approvedPath)
            ? state.approvedDownloadRoots
            : [...state.approvedDownloadRoots, approvedPath]
        }));
        return approvedPath;
      },
      setMaxConcurrentDownloads: (max) => {
        info('Settings updated: maxConcurrentDownloads');
        set({
          maxConcurrentDownloads: clampSettingInteger(max, 1, 12, 3)
        });
      },
      setGlobalSpeedLimit: (limit) => {
        const normalized = normalizeSpeedLimitForBackend(limit);
        if (limit.trim() && !normalized) {
          return Promise.reject(new Error('Global speed limit is invalid'));
        }
        return enqueueGlobalSpeedLimitOperation(async () => {
          await waitForSettingsHydration();
          await invoke('set_global_speed_limit', {
            limit: normalized
          });
          info('Settings updated: globalSpeedLimit');
          set({ globalSpeedLimit: normalized ?? '' });
          await latestSettingsPersistenceWrite;
        });
      },
      toggleQuickSpeedLimit: () => enqueueGlobalSpeedLimitOperation(async () => {
        await waitForSettingsHydration();
        const current = get();
        if (normalizeSpeedLimitForBackend(current.globalSpeedLimit)) {
          await invoke('set_global_speed_limit', { limit: null });
          info('Settings updated: globalSpeedLimit');
          set({ globalSpeedLimit: '' });
          await latestSettingsPersistenceWrite;
          return false;
        }
        const kib = clampSettingInteger(current.lastCustomSpeedLimitKiB, 1, 10_485_760, 1024);
        const unit = current.lastCustomSpeedLimitUnit === 'KB/s' ? 'KB/s' : 'MB/s';
        const formatted = unit === 'MB/s' && kib % 1024 === 0
          ? `${kib / 1024}M`
          : `${kib}K`;
        const normalized = normalizeSpeedLimitForBackend(formatted);
        if (!normalized) {
          throw new Error('Global speed limit is invalid');
        }
        await invoke('set_global_speed_limit', { limit: normalized });
        info('Settings updated: globalSpeedLimit');
        set({ globalSpeedLimit: normalized });
        await latestSettingsPersistenceWrite;
        return true;
      }),
      saveGlobalSpeedLimitSettings: (limit, lastCustomSpeedLimitKiB, lastCustomSpeedLimitUnit) => {
        const normalized = normalizeSpeedLimitForBackend(limit);
        if (limit.trim() && !normalized) {
          return Promise.reject(new Error('Global speed limit is invalid'));
        }
        return enqueueGlobalSpeedLimitOperation(async () => {
          await waitForSettingsHydration();
          await invoke('set_global_speed_limit', {
            limit: normalized
          });
          info('Settings updated: globalSpeedLimit');
          set({
            globalSpeedLimit: normalized ?? '',
            lastCustomSpeedLimitKiB: clampSettingInteger(lastCustomSpeedLimitKiB, 1, 10_485_760, 1024),
            lastCustomSpeedLimitUnit: lastCustomSpeedLimitUnit === 'KB/s' || lastCustomSpeedLimitUnit === 'MB/s'
              ? lastCustomSpeedLimitUnit
              : 'MB/s'
          });
          await latestSettingsPersistenceWrite;
        });
      },
      setTorrentOverallUploadLimit: (limit) => {
        const normalizedLimit = normalizeSpeedLimitForBackend(limit);
        if (limit.trim() && !normalizedLimit) {
          return Promise.reject(new Error('Torrent overall upload limit is invalid'));
        }
        const normalized = normalizedLimit ?? '';
        const apply = async () => {
          await invoke('set_torrent_overall_upload_limit', {
            limit: normalized || null
          });
          info('Settings updated: torrentOverallUploadLimit');
          set({ torrentOverallUploadLimit: normalized });
        };
        const result = torrentOverallUploadLimitQueue.then(apply, apply);
        torrentOverallUploadLimitQueue = result.then(() => undefined, () => undefined);
        return result;
      },
      setSpeedLimitPresetValues: (speedLimitPresetValues) => set({ speedLimitPresetValues }),
      setLogsEnabled: (logsEnabled) => set({ logsEnabled }),
      setSidebarPosition: (sidebarPosition) => {
        const safe = isAllowedSetting(SIDEBAR_POSITION_VALUES, sidebarPosition) ? sidebarPosition : 'auto';
        set({ sidebarPosition: safe });
      },
      setFoldersCollapsed: (isFoldersCollapsed) => set({ isFoldersCollapsed }),
      toggleFoldersCollapsed: () => set(state => ({ isFoldersCollapsed: !state.isFoldersCollapsed })),
      setMainWindowSize: (size) => {
        const normalized = normalizeMainWindowSize(size);
        if (normalized) set({ mainWindowSize: normalized });
      },
      setActiveView: (view) => set({ activeView: view }),
      setActiveSettingsTab: (activeSettingsTab) => {
        const safe = isAllowedSetting(SETTINGS_TAB_VALUES, activeSettingsTab) ? activeSettingsTab : 'downloads';
        set({ activeSettingsTab: safe });
      },
      setScheduler: (scheduler) => set({ scheduler }),
      setSchedulerRunning: (schedulerRunning) => set({ schedulerRunning }),
      setSchedulerActiveDownloadIds: (schedulerActiveDownloadIds) => set({ schedulerActiveDownloadIds }),
      persistSchedulerTracking: (ids, running) => {
        const schedulerActiveDownloadIds = [...new Set(
          sanitizeSchedulerActiveDownloadIds(ids, [])
        )];
        set({
          schedulerActiveDownloadIds,
          schedulerRunning: running ?? schedulerActiveDownloadIds.length > 0
        });
        // `waitForSettingsPersistence` intentionally observes only the queue's
        // rejection-swallowing tail. Scheduler ACKs require confirmation from
        // the actual write triggered by this state update.
        return latestSettingsPersistenceWrite;
      },
      setSchedulerLastStartKey: (schedulerLastStartKey) => set({ schedulerLastStartKey }),
      setSchedulerLastStopKey: (schedulerLastStopKey) => set({ schedulerLastStopKey }),
      setLastCustomSpeedLimitKiB: (lastCustomSpeedLimitKiB) => set({
        lastCustomSpeedLimitKiB: clampSettingInteger(lastCustomSpeedLimitKiB, 1, 10_485_760, 1024)
      }),
      setLastCustomSpeedLimitUnit: (lastCustomSpeedLimitUnit) => set({
        lastCustomSpeedLimitUnit: lastCustomSpeedLimitUnit === 'KB/s' || lastCustomSpeedLimitUnit === 'MB/s'
          ? lastCustomSpeedLimitUnit
          : 'MB/s'
      }),
      toggleSidebar: () => set((state) => ({ isSidebarVisible: !state.isSidebarVisible })),

      setPerServerConnections: (perServerConnections) => set({
        perServerConnections: clampSettingInteger(perServerConnections, 1, 16, 16)
      }),
      setMaxAutomaticRetries: (maxAutomaticRetries) => set({
        maxAutomaticRetries: clampSettingInteger(maxAutomaticRetries, 0, 10, 3)
      }),
      setMinimumNormalDownloadSpeedKiB: (minimumNormalDownloadSpeedKiB) => set({
        minimumNormalDownloadSpeedKiB: clampSettingInteger(
          minimumNormalDownloadSpeedKiB,
          0,
          1_048_576,
          0
        )
      }),
      setRetryNotFoundErrors: (retryNotFoundErrors) => set({ retryNotFoundErrors }),
      setAdaptiveMirrorSelection: (adaptiveMirrorSelection) => set({ adaptiveMirrorSelection }),
      setShowNotifications: (showNotifications) => set({ showNotifications }),
      setPlayCompletionSound: (playCompletionSound) => set({ playCompletionSound }),
      setAutoAddClipboardLinks: (autoAddClipboardLinks) => set({ autoAddClipboardLinks }),
      setAutoStartDownloads: (autoStartDownloads) => set({ autoStartDownloads }),
      setAppFontSize: (appFontSize) => {
        const safe = isAllowedSetting(APP_FONT_SIZE_VALUES, appFontSize) ? appFontSize : 'standard';
        set({ appFontSize: safe });
      },
      setListRowDensity: (listRowDensity) => {
        const safe = isAllowedSetting(LIST_ROW_DENSITY_VALUES, listRowDensity) ? listRowDensity : 'standard';
        set({ listRowDensity: safe });
      },
      setShowDockBadge: (showDockBadge) => {
        set(state => ({
          showDockBadge,
          dockBadgeSyncVersion: state.dockBadgeSyncVersion + 1
        }));
      },
      setShowMenuBarIcon: (showMenuBarIcon) => set({ showMenuBarIcon }),
      setHideDockIconWhenClosed: (hideDockIconWhenClosed) => set({ hideDockIconWhenClosed }),
      setMacOsVisibilityMode: (macOsVisibilityMode) => {
        const safe = isAllowedSetting(MACOS_VISIBILITY_MODE_VALUES, macOsVisibilityMode)
          ? macOsVisibilityMode
          : 'both';
        info(`Settings updated: macOsVisibilityMode=${safe}`);
        set({
          macOsVisibilityMode: safe,
          showMenuBarIcon: safe !== 'dock',
        });
      },
      syncStartAtLogin: () => {
        if (startAtLoginSyncRequest) return startAtLoginSyncRequest;

        const request = enqueueStartAtLoginOperation(async () => {
          set({ startAtLoginSyncState: 'syncing' });
          const status = await invoke('get_start_at_login');
          set({
            startAtLogin: status.supported && status.enabled,
            startAtLoginSupported: status.supported,
            startAtLoginRequiresApproval: status.requiresApproval,
            startAtLoginSyncState: 'ready'
          });
          return status;
        }).catch(error => {
          set({ startAtLoginSyncState: 'error' });
          throw error;
        });

        let trackedRequest: Promise<LoginStartStatus>;
        trackedRequest = request.finally(() => {
          if (startAtLoginSyncRequest === trackedRequest) {
            startAtLoginSyncRequest = null;
          }
        });
        startAtLoginSyncRequest = trackedRequest;
        return trackedRequest;
      },
      setStartAtLogin: (enabled) => enqueueStartAtLoginOperation(async () => {
        set({ startAtLoginSyncState: 'syncing' });
        try {
          const status = await invoke('set_start_at_login', { enabled });
          set({
            startAtLogin: status.supported && status.enabled,
            startAtLoginSupported: status.supported,
            startAtLoginRequiresApproval: status.requiresApproval,
            startAtLoginSyncState: 'ready'
          });
          return status;
        } catch (error) {
          set({ startAtLoginSyncState: 'error' });
          throw error;
        }
      }),
      openLoginItemsSettings: () => invoke('open_login_items_settings'),
      setProxyMode: (proxyMode) => {
        const safe = isAllowedSetting(PROXY_MODE_VALUES, proxyMode) ? proxyMode : 'none';
        set({ proxyMode: safe });
      },
      setProxyHost: (proxyHost) => set({ proxyHost }),
      setProxyPort: (proxyPort) => set({
        proxyPort: Number.isFinite(proxyPort)
          ? Math.min(65535, Math.max(1, Math.trunc(proxyPort)))
          : 8080
      }),
      setProxyBypass: (proxyBypass) => set({
        proxyBypass: proxyBypass
          .replace(/[\r\n\t]+/g, ', ')
          .replace(/[\0-\x1f]/g, '')
          .replace(/,\s*,+/g, ', ')
      }),
      setTorrentEnableDht: (torrentEnableDht) => set({ torrentEnableDht }),
      setTorrentEnableDht6: (torrentEnableDht6) => set({ torrentEnableDht6 }),
      setTorrentEnablePex: (torrentEnablePex) => set({ torrentEnablePex }),
      setTorrentEnableLpd: (torrentEnableLpd) => set({ torrentEnableLpd }),
      setTorrentListenPort: (torrentListenPort) => set({ torrentListenPort }),
      setTorrentDhtListenPort: (torrentDhtListenPort) => set({ torrentDhtListenPort }),
      setTorrentExternalIp: (torrentExternalIp) => set({ torrentExternalIp }),
      setTorrentDhtEntryPoint: (torrentDhtEntryPoint) => set({ torrentDhtEntryPoint }),
      setTorrentDhtEntryPoint6: (torrentDhtEntryPoint6) => set({ torrentDhtEntryPoint6 }),
      setTorrentDhtListenAddr6: (torrentDhtListenAddr6) => set({ torrentDhtListenAddr6 }),
      setTorrentLpdInterface: (torrentLpdInterface) => set({ torrentLpdInterface }),
      setTorrentPeerIdPrefix: (torrentPeerIdPrefix) => set({ torrentPeerIdPrefix }),
      setTorrentPeerAgent: (torrentPeerAgent) => set({ torrentPeerAgent }),
      setTorrentBindAddress: (torrentBindAddress) => {
        let accepted = true;
        set(state => {
          if (!state.torrentIpv6Enabled && torrentBindAddress.includes(':')) {
            accepted = false;
            return state;
          }
          return { torrentBindAddress };
        });
        return accepted;
      },
      setAria2DiskCache: (aria2DiskCache) => set({ aria2DiskCache }),
      setTorrentMaxOpenFiles: (value) => {
        const normalized = normalizeTorrentMaxOpenFiles(value);
        if (normalized === undefined) {
          return Promise.reject(new Error(
            `Torrent maximum open files must be between ${MIN_TORRENT_MAX_OPEN_FILES} and ${MAX_TORRENT_MAX_OPEN_FILES}`
          ));
        }
        const apply = async () => {
          await invoke('set_torrent_max_open_files', { max_open_files: normalized });
          info('Settings updated: torrentMaxOpenFiles');
          set({ torrentMaxOpenFiles: normalized });
        };
        const result = torrentMaxOpenFilesQueue.then(apply, apply);
        torrentMaxOpenFilesQueue = result.then(() => undefined, () => undefined);
        return result;
      },
      setTorrentDhtMessageTimeout: (value) => {
        const normalized = normalizeTorrentDhtMessageTimeout(value);
        set({
          torrentDhtMessageTimeout: normalized
            ?? DEFAULT_TORRENT_DHT_MESSAGE_TIMEOUT
        });
      },
      setTorrentSeparateSeedSlots: (torrentSeparateSeedSlots) => set({ torrentSeparateSeedSlots }),
      setTorrentMaxConcurrentSeeds: (value) => set({
        torrentMaxConcurrentSeeds: Number.isInteger(value) && value >= 1 && value <= 64
          ? value
          : DEFAULT_TORRENT_MAX_CONCURRENT_SEEDS
      }),
      setTorrentIpv6Enabled: (torrentIpv6Enabled) => set(state => ({
        torrentIpv6Enabled,
        // An IPv6 bind address is invalid once IPv6 transport is disabled.
        // Clear it as part of the same state transition so the next durable
        // settings save cannot fail on a cross-field contradiction.
        ...(torrentIpv6Enabled || !state.torrentBindAddress.includes(':')
          ? {}
          : { torrentBindAddress: '' })
      })),
      setCustomUserAgent: (customUserAgent) => set({ customUserAgent }),
      setAskWhereToSaveEachFile: (askWhereToSaveEachFile) => set({ askWhereToSaveEachFile }),
      setPreventsSleepWhileDownloading: (preventsSleepWhileDownloading) => {
        info('Settings updated: preventsSleepWhileDownloading');
        set({ preventsSleepWhileDownloading });
      },
      setPreventsDisplaySleepWhileDownloading: (preventsDisplaySleepWhileDownloading) => {
        info('Settings updated: preventsDisplaySleepWhileDownloading');
        set({ preventsDisplaySleepWhileDownloading });
      },
      setMediaCookieSource: (mediaCookieSource) => {
        const safe = isAllowedSetting(MEDIA_COOKIE_SOURCE_VALUES, mediaCookieSource) ? mediaCookieSource : 'none';
        info('Settings updated: mediaCookieSource');
        set({ mediaCookieSource: safe });
      },
      setMediaCookieBrowserProfile: (browser, profile) => {
        if (browser === 'none' || !isAllowedSetting(MEDIA_COOKIE_SOURCE_VALUES, browser)) return;
        const trimmedProfile = profile.trim();
        info('Settings updated: mediaCookieBrowserProfiles');
        set(state => {
          const profiles = { ...state.mediaCookieBrowserProfiles };
          if (trimmedProfile) profiles[browser] = trimmedProfile;
          else delete profiles[browser];
          return { mediaCookieBrowserProfiles: profiles };
        });
      },
      setMediaCookieFile: (mediaCookieFile) => {
        info('Settings updated: mediaCookieFile');
        set({ mediaCookieFile: mediaCookieFile.trim() });
      },
      setMediaDefaults: (partial) => {
        info('Settings updated: mediaDefaults');
        set(state => ({
          mediaDefaults: sanitizeMediaDefaults({ ...state.mediaDefaults, ...partial })
        }));
      },
      setExternalHandoffApiEnabled: (externalHandoffApiEnabled) => {
        info(`Settings updated: externalHandoffApiEnabled=${externalHandoffApiEnabled}`);
        set({ externalHandoffApiEnabled: Boolean(externalHandoffApiEnabled) });
      },
      setRememberLastUsedDownloadDirectory: (rememberLastUsedDownloadDirectory) => {
        info('Settings updated: rememberLastUsedDownloadDirectory');
        set({
          rememberLastUsedDownloadDirectory,
          ...(rememberLastUsedDownloadDirectory ? {} : { lastUsedDownloadDirectory: null })
        });
      },
      setLastUsedDownloadDirectory: (path) => {
        const trimmedPath = path.trim();
        if (!trimmedPath) return;
        set({ lastUsedDownloadDirectory: trimmedPath });
      },
      setCategorySubfoldersEnabled: (categorySubfoldersEnabled) => {
        info('Settings updated: categorySubfoldersEnabled');
        set({ categorySubfoldersEnabled });
      },
      setCategorySubfolder: (category, subfolder) => {
        info(`Settings updated: category subfolder ${category}`);
        set((state) => {
          const nextCategories = state.downloadCategories.map(rule =>
            rule.id === category
              ? {
                  ...rule,
                  subfolder: normalizeCategorySubfolder(
                    subfolder,
                    rule.isBuiltIn
                      ? (DEFAULT_CATEGORY_SUBFOLDERS[rule.id] ?? rule.id)
                      : sanitizeCategorySubfolderSuggestion(rule.name)
                  ),
                }
              : rule
          );
          const projected = projectCategoryMaps(nextCategories);
          return {
            downloadCategories: nextCategories,
            categorySubfolders: projected.categorySubfolders,
            categoryDirectoryOverrides: projected.categoryDirectoryOverrides,
          };
        });
      },
      setCategoryDirectoryOverride: (category, path) => {
        info(`Settings updated: category directory override ${category}`);
        set((state) => {
          const trimmed = path?.trim();
          const nextCategories = state.downloadCategories.map(rule => {
            if (rule.id !== category) return rule;
            const updated: DownloadCategoryRule = { ...rule };
            if (trimmed) updated.directoryOverride = trimmed;
            else delete updated.directoryOverride;
            return updated;
          });
          const projected = projectCategoryMaps(nextCategories);
          return {
            downloadCategories: nextCategories,
            categorySubfolders: projected.categorySubfolders,
            categoryDirectoryOverrides: projected.categoryDirectoryOverrides,
          };
        });
      },
      addCustomCategory: (draft) => {
        const name = normalizeCategoryName(draft.name);
        if (!name) return null;
        const current = get().downloadCategories;
        const customCount = current.filter(rule => !rule.isBuiltIn).length;
        if (customCount >= MAX_CUSTOM_CATEGORIES) return null;

        const id = createCustomCategoryId();
        const fallbackSubfolder = sanitizeCategorySubfolderSuggestion(name) || 'Custom';
        const subfolder = normalizeCategorySubfolder(draft.subfolder, fallbackSubfolder);
        const override = draft.directoryOverride?.trim();
        const newRule: DownloadCategoryRule = {
          id,
          name,
          isBuiltIn: false,
          extensions: [],
          subfolder,
          ...(override ? { directoryOverride: override } : {}),
          icon: draft.icon ?? 'folder',
          color: draft.color ?? 'sky',
        };

        const otherIndex = current.findIndex(rule => rule.id === 'Other');
        const inserted = otherIndex >= 0
          ? [...current.slice(0, otherIndex), newRule, ...current.slice(otherIndex)]
          : [...current, newRule];
        const withExtensions = applyCategoryExtensions(inserted, id, draft.extensions);
        const sanitized = sanitizeDownloadCategories(withExtensions);
        const projected = projectCategoryMaps(sanitized);
        const created = sanitized.find(rule => rule.id === id) ?? null;
        if (!created) return null;

        info(`Settings updated: added custom category ${id}`);
        set({
          downloadCategories: sanitized,
          categorySubfolders: projected.categorySubfolders,
          categoryDirectoryOverrides: projected.categoryDirectoryOverrides,
        });
        return created;
      },
      updateCategory: (categoryId, patch) => {
        const current = get().downloadCategories;
        const existing = current.find(rule => rule.id === categoryId);
        if (!existing) return false;

        let nextName = existing.name;
        if (!existing.isBuiltIn && patch.name !== undefined) {
          const normalized = normalizeCategoryName(patch.name);
          if (!normalized) return false;
          nextName = normalized;
        }

        const nextSubfolder = patch.subfolder !== undefined
          ? normalizeCategorySubfolder(
              patch.subfolder,
              existing.isBuiltIn
                ? (DEFAULT_CATEGORY_SUBFOLDERS[existing.id] ?? existing.id)
                : sanitizeCategorySubfolderSuggestion(nextName)
            )
          : existing.subfolder;

        let nextOverride = existing.directoryOverride;
        if (patch.directoryOverride !== undefined) {
          const trimmed = patch.directoryOverride?.trim();
          nextOverride = trimmed || undefined;
        }

        let updatedList = current.map(rule => {
          if (rule.id !== categoryId) return rule;
          const updated: DownloadCategoryRule = {
            ...rule,
            name: rule.isBuiltIn ? '' : nextName,
            subfolder: nextSubfolder,
            icon: patch.icon ?? rule.icon,
            color: patch.color ?? rule.color,
          };
          if (nextOverride) updated.directoryOverride = nextOverride;
          else delete updated.directoryOverride;
          return updated;
        });

        if (patch.extensions !== undefined && categoryId !== 'Other') {
          updatedList = applyCategoryExtensions(updatedList, categoryId, patch.extensions);
        }

        const sanitized = sanitizeDownloadCategories(updatedList);
        const projected = projectCategoryMaps(sanitized);
        info(`Settings updated: updated category ${categoryId}`);
        set({
          downloadCategories: sanitized,
          categorySubfolders: projected.categorySubfolders,
          categoryDirectoryOverrides: projected.categoryDirectoryOverrides,
        });
        return true;
      },
      removeCustomCategory: (categoryId) => {
        const current = get().downloadCategories;
        const existing = current.find(rule => rule.id === categoryId);
        if (!existing || existing.isBuiltIn) return false;

        const remaining = current.filter(rule => rule.id !== categoryId);
        const restored = restoreOrphanedBuiltInExtensions(existing.extensions, remaining);
        const sanitized = sanitizeDownloadCategories(restored);
        const projected = projectCategoryMaps(sanitized);
        info(`Settings updated: removed custom category ${categoryId}`);
        set({
          downloadCategories: sanitized,
          categorySubfolders: projected.categorySubfolders,
          categoryDirectoryOverrides: projected.categoryDirectoryOverrides,
        });
        return true;
      },
      resetBuiltInCategory: (categoryId) => {
        const defaults = createDefaultDownloadCategories();
        const builtInDefault = defaults.find(rule => rule.id === categoryId);
        if (!builtInDefault) return false;

        const current = get().downloadCategories;
        const previousRule = current.find(rule => rule.id === categoryId);
        // Restore built-in default extensions without silently stealing
        // extensions that the user explicitly assigned to custom categories.
        const restoredExtensions = effectiveBuiltInDefaultExtensions(categoryId, current);
        const restoredSet = new Set(restoredExtensions.map(ext => ext.toLowerCase()));
        const removedExtensions = (previousRule?.extensions ?? []).filter(
          ext => !restoredSet.has(ext.toLowerCase())
        );
        let nextCategories = current.map(rule =>
          rule.id === categoryId
            ? {
                ...builtInDefault,
                extensions: [...restoredExtensions],
              }
            : rule
        );
        if (categoryId !== 'Other') {
          nextCategories = applyCategoryExtensions(
            nextCategories,
            categoryId,
            restoredExtensions
          );
        }
        if (removedExtensions.length > 0) {
          nextCategories = restoreOrphanedBuiltInExtensions(removedExtensions, nextCategories);
        }
        const sanitized = sanitizeDownloadCategories(nextCategories);
        const projected = projectCategoryMaps(sanitized);
        info(`Settings updated: reset built-in category ${categoryId}`);
        set({
          downloadCategories: sanitized,
          categorySubfolders: projected.categorySubfolders,
          categoryDirectoryOverrides: projected.categoryDirectoryOverrides,
        });
        return true;
      },
      resetCategoryLocations: (options) => {
        info('Settings updated: resetCategoryLocations');
        const defaults = createDefaultDownloadCategories();
        if (options?.keepCustomCategories) {
          const customCategories = get().downloadCategories.filter(rule => !rule.isBuiltIn);
          const otherDefault = defaults.find(rule => rule.id === 'Other')!;
          const combined = [
            ...defaults.filter(rule => rule.id !== 'Other'),
            ...customCategories,
            otherDefault,
          ];
          const sanitized = sanitizeDownloadCategories(combined);
          const projected = projectCategoryMaps(sanitized);
          set({
            downloadCategories: sanitized,
            categorySubfolders: projected.categorySubfolders,
            categoryDirectoryOverrides: projected.categoryDirectoryOverrides,
          });
          return;
        }
        const projected = projectCategoryMaps(defaults);
        set({
          downloadCategories: defaults,
          categorySubfolders: projected.categorySubfolders,
          categoryDirectoryOverrides: projected.categoryDirectoryOverrides,
        });
      },
      addSiteLogin: (login) => set((state) => ({
        siteLogins: [...state.siteLogins, login]
      })),
      removeSiteLogin: (id) => set((state) => ({
        siteLogins: state.siteLogins.filter((login) => login.id !== id)
      })),
      regeneratePairingToken: async () => {
        const current = get();
        if (!current.keychainAccessReady && !current.isPairingTokenPersistent) {
          set({ showKeychainModal: true });
          throw new Error(i18n.t($ => $.keychain.accessRequired));
        }
        const result = await invoke('regenerate_pairing_token');
        if (!result.persistent) {
          throw new Error(result.error || i18n.t($ => $.keychain.storeUnavailable));
        }
        set({
          extensionPairingToken: result.token,
          isPairingTokenPersistent: true,
          showKeychainModal: false
        });
      },
      hydratePairingToken: async (isCurrent) => {
        // The backend migrates legacy settings copies and reads the token from
        // the credential store after the app state is ready to receive it.
        // Portable mode remains the explicit folder-contained exception.
        const result = await requestPairingTokenHydration();
        if (isCurrent && !isCurrent()) return false;
        set({ 
          extensionPairingToken: result.token,
          isPairingTokenPersistent: result.persistent,
          showKeychainModal: !result.persistent && !get().keychainPromptDismissed
        });
        return result.tokenChanged;
      },
      hydrateSessionPairingToken: async (isCurrent) => {
        const result = await invoke('get_session_pairing_token');
        if (isCurrent && !isCurrent()) return;
        set({
          extensionPairingToken: result.token,
          isPairingTokenPersistent: false,
          keychainAccessReady: false
        });
      },
      setAutoCheckUpdates: (autoCheckUpdates: boolean) => set({ autoCheckUpdates }),
      setShowKeychainModal: (show: boolean) => set({ showKeychainModal: show }),
      setKeychainAccessReady: (ready: boolean) => set({ keychainAccessReady: ready }),
      dismissKeychainPrompt: (version?: string) => set(state => ({
        keychainAccessGranted: false,
        isPairingTokenPersistent: false,
        keychainAccessReady: false,
        keychainAccessVersion: version || state.keychainAccessVersion,
        keychainPromptDismissed: true,
        showKeychainModal: false
      })),
    }),
    {
      name: 'firelink-settings',
      storage: createJSONStorage(() => tauriStorage),
      version: 6,
      migrate: (persistedState) => {
        if (!persistedState || typeof persistedState !== 'object') {
          return persistedState as SettingsState;
        }
        const persisted = persistedState as Partial<SettingsState>;
        const locations = normalizeDownloadLocationSettings(
          persisted as Partial<SettingsState> & {
            defaultDownloadPath?: unknown;
            downloadDirectories?: unknown;
          }
        );
        const macOsVisibilityMode = resolvePersistedMacOsVisibilityMode(persisted, 'both');
        return {
          ...persisted,
          ...locations,
          macOsVisibilityMode,
          scheduler: persisted.scheduler
            ? {
                ...persisted.scheduler,
                selectedQueueIds: Array.isArray(persisted.scheduler.selectedQueueIds)
                  && persisted.scheduler.selectedQueueIds.length > 0
                  ? persisted.scheduler.selectedQueueIds
                  : [DEFAULT_SCHEDULER_QUEUE_ID]
              }
            : persisted.scheduler,
          siteLogins: Array.isArray(persisted.siteLogins) ? persisted.siteLogins : [],
          approvedDownloadRoots: Array.isArray(persisted.approvedDownloadRoots)
            ? persisted.approvedDownloadRoots
            : [],
          speedLimitPresetValues: Array.isArray(persisted.speedLimitPresetValues)
            ? persisted.speedLimitPresetValues
            : DEFAULT_SPEED_LIMIT_PRESET_VALUES,
          logsEnabled: persisted.logsEnabled === true
        } as SettingsState;
      },
      onRehydrateStorage: () => (state, error) => {
        if (error || !state) {
          shouldPersistLegacyFoldersFallback = false;
          return;
        }
        if (!shouldPersistLegacyFoldersFallback) return;
        shouldPersistLegacyFoldersFallback = false;
        state.setFoldersCollapsed(state.isFoldersCollapsed);
      },
      partialize: (state): PersistedSettingsSnapshot => {
        const schedulerActiveDownloadIds = sanitizeSchedulerActiveDownloadIds(
          state.schedulerActiveDownloadIds,
          []
        );
        return ({
        theme: state.theme,
        fontFamily: state.fontFamily,
        windowControlStyle: state.windowControlStyle,
        calendarPreference: state.calendarPreference,
        language: state.language,
        baseDownloadFolder: state.baseDownloadFolder,
        categorySubfoldersEnabled: state.categorySubfoldersEnabled,
        categorySubfolders: state.categorySubfolders,
        categoryDirectoryOverrides: state.categoryDirectoryOverrides,
        downloadCategories: state.downloadCategories,
        rememberLastUsedDownloadDirectory: state.rememberLastUsedDownloadDirectory,
        approvedDownloadRoots: state.approvedDownloadRoots,
        maxConcurrentDownloads: state.maxConcurrentDownloads,
        globalSpeedLimit: state.globalSpeedLimit,
        torrentOverallUploadLimit: state.torrentOverallUploadLimit,
        speedLimitPresetValues: state.speedLimitPresetValues,
        logsEnabled: state.logsEnabled,
        isSidebarVisible: state.isSidebarVisible,
        isFoldersCollapsed: state.isFoldersCollapsed,
        mainWindowSize: state.mainWindowSize ?? undefined,
        sidebarPosition: state.sidebarPosition,
        activeSettingsTab: state.activeSettingsTab,
        scheduler: state.scheduler,
        schedulerRunning: state.schedulerRunning && schedulerActiveDownloadIds.length > 0,
        schedulerActiveDownloadIds,
        schedulerLastStartKey: state.schedulerLastStartKey,
        schedulerLastStopKey: state.schedulerLastStopKey,
        lastCustomSpeedLimitKiB: state.lastCustomSpeedLimitKiB,
        lastCustomSpeedLimitUnit: state.lastCustomSpeedLimitUnit,
        
        perServerConnections: state.perServerConnections,
        maxAutomaticRetries: state.maxAutomaticRetries,
        minimumNormalDownloadSpeedKiB: state.minimumNormalDownloadSpeedKiB,
        retryNotFoundErrors: state.retryNotFoundErrors,
        adaptiveMirrorSelection: state.adaptiveMirrorSelection,
        showNotifications: state.showNotifications,
        playCompletionSound: state.playCompletionSound,
        autoAddClipboardLinks: state.autoAddClipboardLinks,
        autoStartDownloads: state.autoStartDownloads,
        appFontSize: state.appFontSize,
        listRowDensity: state.listRowDensity,
        showDockBadge: state.showDockBadge,
        showMenuBarIcon: state.showMenuBarIcon,
        hideDockIconWhenClosed: state.hideDockIconWhenClosed,
        macOsVisibilityMode: state.macOsVisibilityMode,
        proxyMode: state.proxyMode,
        proxyHost: state.proxyHost,
        proxyPort: state.proxyPort,
        proxyBypass: state.proxyBypass,
        torrentEnableDht: state.torrentEnableDht,
        torrentEnableDht6: state.torrentEnableDht6,
        torrentEnablePex: state.torrentEnablePex,
        torrentEnableLpd: state.torrentEnableLpd,
        torrentMaxOpenFiles: state.torrentMaxOpenFiles,
        torrentDhtMessageTimeout: state.torrentDhtMessageTimeout,
        torrentSeparateSeedSlots: state.torrentSeparateSeedSlots,
        torrentMaxConcurrentSeeds: state.torrentMaxConcurrentSeeds,
        torrentIpv6Enabled: state.torrentIpv6Enabled,
        torrentListenPort: state.torrentListenPort,
        torrentDhtListenPort: state.torrentDhtListenPort,
        torrentExternalIp: state.torrentExternalIp,
        torrentDhtEntryPoint: state.torrentDhtEntryPoint,
        torrentDhtEntryPoint6: state.torrentDhtEntryPoint6,
        torrentDhtListenAddr6: state.torrentDhtListenAddr6,
        torrentLpdInterface: state.torrentLpdInterface,
        torrentPeerIdPrefix: state.torrentPeerIdPrefix,
        torrentPeerAgent: state.torrentPeerAgent,
        torrentBindAddress: state.torrentBindAddress,
        aria2DiskCache: state.aria2DiskCache,
        customUserAgent: state.customUserAgent,
        askWhereToSaveEachFile: state.askWhereToSaveEachFile,
        preventsSleepWhileDownloading: state.preventsSleepWhileDownloading,
        preventsDisplaySleepWhileDownloading: state.preventsDisplaySleepWhileDownloading,
        mediaCookieSource: state.mediaCookieSource,
        mediaCookieBrowserProfiles: state.mediaCookieBrowserProfiles,
        mediaCookieFile: state.mediaCookieFile,
        mediaDefaults: state.mediaDefaults,
        externalHandoffApiEnabled: state.externalHandoffApiEnabled,
        siteLogins: state.siteLogins,
        keychainAccessGranted: state.keychainAccessGranted,
        keychainAccessVersion: state.keychainAccessVersion,
        keychainPromptDismissed: state.keychainPromptDismissed,
        autoCheckUpdates: state.autoCheckUpdates
        });
      },
      merge: (persistedState: unknown, currentState) => {
        const persisted = persistedState && typeof persistedState === 'object'
          ? persistedState as Partial<SettingsState>
          : {};
        shouldPersistLegacyFoldersFallback = false;
        const legacyFoldersCollapsed = readLegacyFoldersCollapsed();
        if (typeof persisted.isFoldersCollapsed !== 'boolean' && legacyFoldersCollapsed !== undefined) {
          shouldPersistLegacyFoldersFallback = true;
        }
        const foldersCollapsedFallback = legacyFoldersCollapsed
          ?? currentState.isFoldersCollapsed;
        const locations = normalizeDownloadLocationSettings(persisted);
        const schedulerActiveDownloadIds = sanitizeSchedulerActiveDownloadIds(
          persisted.schedulerActiveDownloadIds,
          currentState.schedulerActiveDownloadIds
        );
        return ({
          ...currentState,
          ...persisted,
          ...locations,
          extensionPairingToken: currentState.extensionPairingToken,
          // Never hydrate the remembered Add-window path from persisted data.
          lastUsedDownloadDirectory: currentState.lastUsedDownloadDirectory,
          keychainAccessReady: currentState.keychainAccessReady,
          activeView: currentState.activeView,
          showKeychainModal: currentState.showKeychainModal,
          dockBadgeSyncVersion: currentState.dockBadgeSyncVersion,
          // Login startup is OS-backed and must never be restored from the
          // settings database, including data written by a newer build.
          startAtLogin: currentState.startAtLogin,
          startAtLoginSupported: currentState.startAtLoginSupported,
          startAtLoginRequiresApproval: currentState.startAtLoginRequiresApproval,
          startAtLoginSyncState: currentState.startAtLoginSyncState,
          theme: isAllowedSetting(THEME_VALUES, persisted.theme)
            ? persisted.theme
            : currentState.theme,
          fontFamily: isAllowedSetting(FONT_FAMILY_VALUES, persisted.fontFamily)
            ? persisted.fontFamily
            : currentState.fontFamily,
          windowControlStyle: isAllowedSetting(WINDOW_CONTROL_STYLE_VALUES, persisted.windowControlStyle)
            ? persisted.windowControlStyle
            : currentState.windowControlStyle,
          calendarPreference: isCalendarPreference(persisted.calendarPreference)
            ? persisted.calendarPreference
            : currentState.calendarPreference,
          language: isAppLocalePreference(persisted.language)
            ? persisted.language
            : currentState.language,
          isFoldersCollapsed: persistedBoolean(
            persisted.isFoldersCollapsed,
            foldersCollapsedFallback
          ),
          isSidebarVisible: persistedBoolean(
            persisted.isSidebarVisible,
            currentState.isSidebarVisible
          ),
          mainWindowSize: normalizeMainWindowSize(persisted.mainWindowSize)
            ?? currentState.mainWindowSize,
          appFontSize: isAllowedSetting(APP_FONT_SIZE_VALUES, persisted.appFontSize)
            ? persisted.appFontSize
            : currentState.appFontSize,
          listRowDensity: isAllowedSetting(LIST_ROW_DENSITY_VALUES, persisted.listRowDensity)
            ? persisted.listRowDensity
            : currentState.listRowDensity,
          torrentEnableDht: persistedBoolean(persisted.torrentEnableDht, currentState.torrentEnableDht),
          torrentEnableDht6: persistedBoolean(persisted.torrentEnableDht6, currentState.torrentEnableDht6),
          torrentEnablePex: persistedBoolean(persisted.torrentEnablePex, currentState.torrentEnablePex),
          torrentEnableLpd: persistedBoolean(persisted.torrentEnableLpd, currentState.torrentEnableLpd),
          torrentMaxOpenFiles: normalizeTorrentMaxOpenFiles(persisted.torrentMaxOpenFiles)
            ?? currentState.torrentMaxOpenFiles,
          torrentDhtMessageTimeout: normalizeTorrentDhtMessageTimeout(persisted.torrentDhtMessageTimeout)
            ?? currentState.torrentDhtMessageTimeout,
          torrentSeparateSeedSlots: persistedBoolean(
            persisted.torrentSeparateSeedSlots,
            currentState.torrentSeparateSeedSlots
          ),
          torrentMaxConcurrentSeeds: typeof persisted.torrentMaxConcurrentSeeds === 'number'
            && Number.isInteger(persisted.torrentMaxConcurrentSeeds)
            && persisted.torrentMaxConcurrentSeeds >= 1
            && persisted.torrentMaxConcurrentSeeds <= 64
            ? persisted.torrentMaxConcurrentSeeds
            : currentState.torrentMaxConcurrentSeeds,
          torrentIpv6Enabled: persistedBoolean(
            persisted.torrentIpv6Enabled,
            currentState.torrentIpv6Enabled
          ),
          torrentListenPort: typeof persisted.torrentListenPort === 'string'
            ? persisted.torrentListenPort
            : currentState.torrentListenPort,
          torrentDhtListenPort: typeof persisted.torrentDhtListenPort === 'string'
            ? persisted.torrentDhtListenPort
            : currentState.torrentDhtListenPort,
          torrentExternalIp: typeof persisted.torrentExternalIp === 'string'
            ? persisted.torrentExternalIp
            : currentState.torrentExternalIp,
          torrentDhtEntryPoint: typeof persisted.torrentDhtEntryPoint === 'string'
            ? persisted.torrentDhtEntryPoint
            : currentState.torrentDhtEntryPoint,
          torrentDhtEntryPoint6: typeof persisted.torrentDhtEntryPoint6 === 'string'
            ? persisted.torrentDhtEntryPoint6
            : currentState.torrentDhtEntryPoint6,
          torrentDhtListenAddr6: typeof persisted.torrentDhtListenAddr6 === 'string'
            ? persisted.torrentDhtListenAddr6
            : currentState.torrentDhtListenAddr6,
          torrentLpdInterface: typeof persisted.torrentLpdInterface === 'string'
            ? persisted.torrentLpdInterface
            : currentState.torrentLpdInterface,
          torrentPeerIdPrefix: typeof persisted.torrentPeerIdPrefix === 'string'
            ? persisted.torrentPeerIdPrefix
            : currentState.torrentPeerIdPrefix,
          torrentPeerAgent: typeof persisted.torrentPeerAgent === 'string'
            ? persisted.torrentPeerAgent
            : currentState.torrentPeerAgent,
          torrentBindAddress: typeof persisted.torrentBindAddress === 'string'
            ? persisted.torrentBindAddress
            : currentState.torrentBindAddress,
          aria2DiskCache: persistedString(persisted.aria2DiskCache, currentState.aria2DiskCache),
          customUserAgent: persistedString(persisted.customUserAgent, currentState.customUserAgent),
          sidebarPosition: isAllowedSetting(SIDEBAR_POSITION_VALUES, persisted.sidebarPosition)
            ? persisted.sidebarPosition
            : currentState.sidebarPosition,
          proxyMode: isAllowedSetting(PROXY_MODE_VALUES, persisted.proxyMode)
            ? persisted.proxyMode
            : currentState.proxyMode,
          proxyHost: persistedString(persisted.proxyHost, currentState.proxyHost),
          proxyPort: persistedFiniteInteger(persisted.proxyPort, 1, 65_535, currentState.proxyPort),
          proxyBypass: persistedString(persisted.proxyBypass, currentState.proxyBypass)
            .trim()
            .replace(/[\r\n\t]+/g, ', ')
            .replace(/[\0-\x1f]/g, '')
            .replace(/,\s*,+/g, ', '),
          mediaCookieSource: isAllowedSetting(MEDIA_COOKIE_SOURCE_VALUES, persisted.mediaCookieSource)
            ? persisted.mediaCookieSource
            : 'none',
          mediaCookieBrowserProfiles: sanitizeMediaCookieBrowserProfiles(
            persisted.mediaCookieBrowserProfiles
          ),
          mediaCookieFile: persistedString(persisted.mediaCookieFile, currentState.mediaCookieFile),
          mediaDefaults: sanitizeMediaDefaults(persisted.mediaDefaults),
          externalHandoffApiEnabled: persistedBoolean(
            persisted.externalHandoffApiEnabled,
            currentState.externalHandoffApiEnabled
          ),
          activeSettingsTab: isAllowedSetting(SETTINGS_TAB_VALUES, persisted.activeSettingsTab)
            ? persisted.activeSettingsTab
            : currentState.activeSettingsTab,
          showNotifications: persistedBoolean(persisted.showNotifications, currentState.showNotifications),
          playCompletionSound: persistedBoolean(persisted.playCompletionSound, currentState.playCompletionSound),
          autoAddClipboardLinks: persistedBoolean(
            persisted.autoAddClipboardLinks,
            currentState.autoAddClipboardLinks
          ),
          autoStartDownloads: persistedBoolean(
            persisted.autoStartDownloads,
            currentState.autoStartDownloads
          ),
          rememberLastUsedDownloadDirectory: persistedBoolean(
            persisted.rememberLastUsedDownloadDirectory,
            currentState.rememberLastUsedDownloadDirectory
          ),
          showDockBadge: persistedBoolean(persisted.showDockBadge, currentState.showDockBadge),
          showMenuBarIcon: persistedBoolean(persisted.showMenuBarIcon, currentState.showMenuBarIcon),
          hideDockIconWhenClosed: persistedBoolean(
            persisted.hideDockIconWhenClosed,
            currentState.hideDockIconWhenClosed
          ),
          macOsVisibilityMode: resolvePersistedMacOsVisibilityMode(
            persisted,
            currentState.macOsVisibilityMode
          ),
          askWhereToSaveEachFile: persistedBoolean(
            persisted.askWhereToSaveEachFile,
            currentState.askWhereToSaveEachFile
          ),
          preventsSleepWhileDownloading: persistedBoolean(
            persisted.preventsSleepWhileDownloading,
            currentState.preventsSleepWhileDownloading
          ),
          preventsDisplaySleepWhileDownloading: persistedBoolean(
            persisted.preventsDisplaySleepWhileDownloading,
            currentState.preventsDisplaySleepWhileDownloading
          ),
          keychainAccessGranted: persistedBoolean(
            persisted.keychainAccessGranted,
            currentState.keychainAccessGranted
          ),
          keychainAccessVersion: typeof persisted.keychainAccessVersion === 'string'
            ? persisted.keychainAccessVersion
            : currentState.keychainAccessVersion,
          keychainPromptDismissed: persistedBoolean(
            persisted.keychainPromptDismissed,
            currentState.keychainPromptDismissed
          ),
          autoCheckUpdates: persistedBoolean(persisted.autoCheckUpdates, currentState.autoCheckUpdates),
          maxConcurrentDownloads: clampSettingInteger(
            persisted.maxConcurrentDownloads,
            1,
            12,
            currentState.maxConcurrentDownloads
          ),
          torrentOverallUploadLimit: typeof persisted.torrentOverallUploadLimit === 'string'
            ? normalizeSpeedLimitForBackend(persisted.torrentOverallUploadLimit) ?? ''
            : currentState.torrentOverallUploadLimit,
          globalSpeedLimit: typeof persisted.globalSpeedLimit === 'string'
            ? normalizeSpeedLimitForBackend(persisted.globalSpeedLimit) ?? ''
            : currentState.globalSpeedLimit,
          perServerConnections: clampSettingInteger(
            persisted.perServerConnections,
            1,
            16,
            currentState.perServerConnections
          ),
          maxAutomaticRetries: clampSettingInteger(
            persisted.maxAutomaticRetries,
            0,
            10,
            currentState.maxAutomaticRetries
          ),
          minimumNormalDownloadSpeedKiB: clampSettingInteger(
            persisted.minimumNormalDownloadSpeedKiB,
            0,
            1_048_576,
            currentState.minimumNormalDownloadSpeedKiB
          ),
          retryNotFoundErrors: persistedBoolean(
            persisted.retryNotFoundErrors,
            currentState.retryNotFoundErrors
          ),
          adaptiveMirrorSelection: persistedBoolean(
            persisted.adaptiveMirrorSelection,
            currentState.adaptiveMirrorSelection
          ),
          speedLimitPresetValues: Array.isArray(persisted.speedLimitPresetValues)
            ? persisted.speedLimitPresetValues.filter(
              (value): value is number => typeof value === 'number' && Number.isFinite(value)
            )
            : currentState.speedLimitPresetValues,
          lastCustomSpeedLimitKiB: persistedFiniteInteger(
            persisted.lastCustomSpeedLimitKiB,
            1,
            10_485_760,
            currentState.lastCustomSpeedLimitKiB
          ),
          lastCustomSpeedLimitUnit: persisted.lastCustomSpeedLimitUnit === 'KB/s'
            || persisted.lastCustomSpeedLimitUnit === 'MB/s'
            ? persisted.lastCustomSpeedLimitUnit
            : currentState.lastCustomSpeedLimitUnit,
          logsEnabled: persisted.logsEnabled === true,
          approvedDownloadRoots: Array.isArray(persisted.approvedDownloadRoots)
            ? persisted.approvedDownloadRoots.filter((root): root is string => typeof root === 'string')
            : currentState.approvedDownloadRoots,
        scheduler: {
          ...currentState.scheduler,
          ...(isRecord(persisted.scheduler) ? persisted.scheduler : {}),
          enabled: persistedBoolean(persisted.scheduler?.enabled, currentState.scheduler.enabled),
          startTime: persistedString(persisted.scheduler?.startTime, currentState.scheduler.startTime),
          stopTimeEnabled: persistedBoolean(persisted.scheduler?.stopTimeEnabled, currentState.scheduler.stopTimeEnabled),
          stopTime: persistedString(persisted.scheduler?.stopTime, currentState.scheduler.stopTime),
          everyday: persistedBoolean(persisted.scheduler?.everyday, currentState.scheduler.everyday),
          selectedDays: (() => {
            const days = Array.isArray(persisted.scheduler?.selectedDays)
              ? persisted.scheduler.selectedDays.filter((day): day is number => typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6)
              : [];
            return days.length > 0 ? days : currentState.scheduler.selectedDays;
          })(),
          selectedQueueIds: (() => {
            const queues = Array.isArray(persisted.scheduler?.selectedQueueIds)
              ? persisted.scheduler.selectedQueueIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
              : [];
            return queues.length > 0 ? queues : currentState.scheduler.selectedQueueIds;
          })(),
          postQueueAction: isAllowedSetting(POST_QUEUE_ACTION_VALUES, persisted.scheduler?.postQueueAction)
            ? persisted.scheduler.postQueueAction
            : currentState.scheduler.postQueueAction
        },
        schedulerRunning: persistedBoolean(persisted.schedulerRunning, currentState.schedulerRunning)
          && schedulerActiveDownloadIds.length > 0,
        schedulerActiveDownloadIds,
        schedulerLastStartKey: persistedString(persisted.schedulerLastStartKey, currentState.schedulerLastStartKey),
        schedulerTriggeredStartKey: persistedString(
          persisted.schedulerTriggeredStartKey,
          currentState.schedulerTriggeredStartKey
        ),
        schedulerLastStopKey: persistedString(persisted.schedulerLastStopKey, currentState.schedulerLastStopKey),
        siteLogins: Array.isArray(persisted.siteLogins)
          ? sanitizeSiteLogins(persisted.siteLogins)
          : currentState.siteLogins
        });
      }
      }
    )
  )
);

export const waitForSettingsHydration = (): Promise<void> => {
  if (useSettingsStore.persist.hasHydrated()) return Promise.resolve();
  return new Promise(resolve => {
    const unsubscribe = useSettingsStore.persist.onFinishHydration(() => {
      unsubscribe();
      resolve();
    });
  });
};
