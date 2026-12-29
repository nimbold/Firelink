import { UsenetSettings } from './UsenetSettings';
import { useCallback, useRef, useState, useEffect } from 'react';
import {
  type AppFontSize,
  type FontFamily,
  type ListRowDensity,
  type SidebarPosition,
  type WindowControlStyle,
  type SettingsState,
  SettingsTab,
  runSettingsPersistenceTransaction,
  useSettingsStore
} from '../store/useSettingsStore';
import {
  Download, Palette, Globe, Folder, Key,
  Moon, Terminal, Puzzle, Info, Plus, Trash2, Copy, RefreshCw, ShieldAlert, Check,
  ExternalLink, AlertCircle
} from 'lucide-react';
import { open } from '@tauri-apps/plugin-dialog';
import { getVersion } from '@tauri-apps/api/app';
import { openUrl } from '@tauri-apps/plugin-opener';
import { invokeCommand as invoke } from '../ipc';

import { useToast, ToastVariant } from '../contexts/ToastContext';
import type { EngineStatusItem } from '../bindings/EngineStatusItem';
import { WindowDragRegion } from './WindowDragRegion';
import { TorrentNetworkTextInput } from './settings/TorrentNetworkSettingInput';
import { PowerSettingsTab } from './settings/PowerSettingsTab';
import { AboutSettingsTab } from './settings/AboutSettingsTab';
import { MediaDefaultsSettingsCard } from './settings/MediaDefaultsSettingsCard';
import { SettingsSearchBar } from './settings/SettingsSearchBar';
import { useUpdateStore } from '../store/useUpdateStore';
import {
  DEFAULT_CATEGORY_SUBFOLDERS,
  DOWNLOAD_CATEGORIES,
  formatDerivedCategoryPath,
  normalizeCategorySubfolder,
  subfolderFromDerivedCategoryPath
} from '../utils/downloadLocations';
import { usePlatformInfo } from '../utils/platform';
import {
  getBrowserCookieSourceOptions,
  isMediaCookieSourceSupported
} from '../utils/mediaCookieSources';
import {
  isInvalidMediaCookieBrowserProfileError,
  isMediaCookiePermissionDeniedError,
} from '../utils/downloadErrors';
import { normalizeCustomProxy } from '../store/useDownloadStore';
import {
  DEFAULT_TORRENT_DHT_MESSAGE_TIMEOUT,
  MAX_TORRENT_DHT_MESSAGE_TIMEOUT,
  MIN_TORRENT_DHT_MESSAGE_TIMEOUT,
  DEFAULT_TORRENT_MAX_CONCURRENT_SEEDS,
  MAX_TORRENT_MAX_CONCURRENT_SEEDS,
  MIN_TORRENT_MAX_CONCURRENT_SEEDS,
  MAX_TORRENT_MAX_OPEN_FILES,
  MIN_TORRENT_MAX_OPEN_FILES,
  normalizeSpeedLimitForBackend,
  normalizeTorrentDhtMessageTimeout,
  normalizeTorrentMaxConcurrentSeeds,
  normalizeTorrentMaxOpenFiles
} from '../utils/downloads';
import { useTranslation } from 'react-i18next';
import { localeDirection, resolveAppLocale } from '../i18n';
import { createEngineStatusRequestTracker } from '../utils/engineStatusRequests';
import { writeClipboardSecret } from '../utils/clipboard';

const settingsTabs: { type: SettingsTab; icon: typeof Download }[] = [
  { type: 'downloads', icon: Download },
  { type: 'lookandfeel', icon: Palette },
  { type: 'network', icon: Globe },
  { type: 'locations', icon: Folder },
  { type: 'sitelogins', icon: Key },
  { type: 'power', icon: Moon },
  { type: 'engine', icon: Terminal },
  { type: 'integrations', icon: Puzzle },
  { type: 'about', icon: Info },
];

const engineChecks = [
  { kind: 'aria2', name: 'Aria2', command: 'get_aria2_engine_status' },
  { kind: 'ytdlp', name: 'yt-dlp', command: 'get_ytdlp_engine_status' },
  { kind: 'ffmpeg', name: 'FFmpeg', command: 'get_ffmpeg_engine_status' },
  { kind: 'quickjs', name: 'QuickJS', command: 'get_quickjs_engine_status' },
] as const;

type EngineCheck = typeof engineChecks[number];

const FIRELINK_FIREFOX_ADDON_URL = 'https://addons.mozilla.org/en-US/firefox/addon/firelink-companion/';
const FIRELINK_EXTENSION_RELEASES_URL = 'https://github.com/nimbold/Firelink-Extension/releases';

type SystemProxyStatus = 'idle' | 'checking' | 'detected' | 'none' | 'error';

export type NetworkSettingsSection = 'general' | 'discovery' | 'connection' | 'limits' | 'advanced';

const networkSettingsSections: NetworkSettingsSection[] = [
  'general',
  'discovery',
  'connection',
  'limits',
  'advanced',
];

const networkSettingsSectionFromStorage = (): NetworkSettingsSection => {
  try {
    const stored = window.localStorage.getItem('firelink-network-settings-section');
    return networkSettingsSections.includes(stored as NetworkSettingsSection)
      ? stored as NetworkSettingsSection
      : 'general';
  } catch {
    return 'general';
  }
};

const engineStatusCache = new Map<string, EngineStatusItem>();
const engineStatusInFlight = new Map<string, Promise<EngineStatusItem>>();
const engineStatusRequests = createEngineStatusRequestTracker();

const upsertEngineStatus = (items: EngineStatusItem[], item: EngineStatusItem) => {
  const next = items.filter(existing => existing.kind !== item.kind);
  next.push(item);
  return next;
};

const commitBoundedIntegerInput = (
  raw: string,
  fallback: number,
  min: number,
  max: number,
  setValue: (value: number) => void,
  setDraft: (value: string) => void
) => {
  const parsed = Number(raw);
  const next = Number.isFinite(parsed)
    ? Math.min(max, Math.max(min, Math.trunc(parsed)))
    : fallback;
  setValue(next);
  setDraft(String(next));
};

const USER_AGENT_SUGGESTIONS = [
  {
    label: 'Chrome (Windows)',
    detail: 'Windows desktop',
    value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36'
  },
  {
    label: 'Chrome (macOS)',
    detail: 'macOS desktop',
    value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36'
  },
  {
    label: 'Edge (Windows)',
    detail: 'Windows desktop',
    value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0'
  },
  {
    label: 'Firefox (Windows)',
    detail: 'Windows desktop',
    value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:152.0) Gecko/20100101 Firefox/152.0'
  },
  {
    label: 'Firefox (macOS)',
    detail: 'macOS desktop',
    value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:152.0) Gecko/20100101 Firefox/152.0'
  },
  {
    label: 'Safari (macOS)',
    detail: 'macOS desktop',
    value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
  }
] as const;

const buildEngineStatusError = (check: EngineCheck, error: unknown): EngineStatusItem => ({
  name: check.name,
  kind: check.kind,
  expected_sidecar: '',
  resolved_path: null,
  version: null,
  ready: false,
  error: String(error),
  stderr_tail: null,
  remediation_hint: null,
  rpc_port: null,
  daemon_alive: null,
  rpc_ready: null,
  last_stderr_tail: null,
  expects_internal_dir: null,
  has_internal_dir: null,
  has_python_framework: null,
});

const runEngineStatusCheck = (check: EngineCheck, force: boolean) => {
  if (!force) {
    const cached = engineStatusCache.get(check.kind);
    if (cached) return Promise.resolve(cached);
  }

  if (!force) {
    const inFlight = engineStatusInFlight.get(check.kind);
    if (inFlight) return inFlight;
  }

  if (force) engineStatusCache.delete(check.kind);
  const requestId = engineStatusRequests.begin(check.kind);

  const promise = invoke(check.command)
    .then(item => {
      if (item.ready && engineStatusRequests.isCurrent(check.kind, requestId)) {
        engineStatusCache.set(item.kind, item);
      }
      return item;
    })
    .catch(error => buildEngineStatusError(check, error))
    .finally(() => {
      if (engineStatusInFlight.get(check.kind) === promise) {
        engineStatusInFlight.delete(check.kind);
      }
    });

  engineStatusInFlight.set(check.kind, promise);
  return promise;
};

const CategoryFolderInput = ({
  category,
  categoryLabel,
  settings,
  onBrowse,
  disabled = false
}: {
  category: string;
  categoryLabel: string;
  settings: SettingsState;
  onBrowse: () => void;
  disabled?: boolean;
}) => {
  const { t } = useTranslation();
  const base = settings.baseDownloadFolder || '~/Downloads';
  const sub = Object.prototype.hasOwnProperty.call(settings.categorySubfolders, category)
    ? settings.categorySubfolders[category]
    : DEFAULT_CATEGORY_SUBFOLDERS[category as keyof typeof DEFAULT_CATEGORY_SUBFOLDERS];
  const override = settings.categoryDirectoryOverrides[category];
  const displayPath = override ?? formatDerivedCategoryPath(base, sub);

  const [localValue, setLocalValue] = useState<string | null>(null);

  const value = localValue !== null ? localValue : displayPath;

  return (
    <div className="flex items-center gap-2 flex-1 justify-end">
      <input
        type="text"
        value={value}
        disabled={disabled}
        onFocus={() => setLocalValue(displayPath)}
        onChange={(e) => setLocalValue(e.target.value)}
        onBlur={() => {
          const val = localValue ?? displayPath;
          const derivedSubfolder = subfolderFromDerivedCategoryPath(val, base);

          if (!val.trim()) {
            settings.setCategoryDirectoryOverride(category, undefined);
            settings.setCategorySubfolder(category, '');
          } else if (derivedSubfolder !== null) {
            settings.setCategoryDirectoryOverride(category, undefined);
            settings.setCategorySubfolder(
              category,
              normalizeCategorySubfolder(
                derivedSubfolder,
                DEFAULT_CATEGORY_SUBFOLDERS[category as keyof typeof DEFAULT_CATEGORY_SUBFOLDERS]
              )
            );
          } else {
            settings.setCategoryDirectoryOverride(category, val.trim());
          }
          setLocalValue(null);
        }}
        className="app-control flex-1 max-w-[280px] text-[12px] px-3 py-1.5 bg-surface-overlay/50 border-border-color/50 focus:border-accent focus:bg-surface-overlay disabled:opacity-60 disabled:cursor-not-allowed"
        aria-label={t($ => $.settings.locations.categorySubfolder, { category: categoryLabel })}
      />
      <button
        onClick={onBrowse}
        disabled={disabled}
        className="app-button px-3 py-1.5 text-xs text-text-secondary hover:text-text-primary hover:bg-surface-overlay disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-text-secondary"
      >
        {t($ => $.settings.locations.customFolder)}
      </button>
      {override && (
        <button
          onClick={() => {
            settings.setCategoryDirectoryOverride(category, undefined);
            setLocalValue(null);
          }}
          className="app-button px-3 py-1.5 text-xs text-text-secondary hover:text-red-400 hover:bg-red-500/10 hover:border-red-500/30"
        >
          {t($ => $.settings.locations.useAutomatic)}
        </button>
      )}
    </div>
  );
};

interface SettingsViewProps {
  onOpenDonate?: () => void;
}

export default function SettingsView({ onOpenDonate }: SettingsViewProps = {}) {
  const { i18n, t } = useTranslation();
  const settings = useSettingsStore();
  const activeTab = settings.activeSettingsTab;
  const [networkSection, setNetworkSection] = useState<NetworkSettingsSection>(networkSettingsSectionFromStorage);
  const isRtl = localeDirection(resolveAppLocale(i18n.language)) === 'rtl';
  const isSidebarOnRight = settings.sidebarPosition === 'right'
    || (settings.sidebarPosition === 'auto' && isRtl);
  const platform = usePlatformInfo();
  const mediaCookieSourceOptions = getBrowserCookieSourceOptions(
    platform.os,
    settings.mediaCookieSource
  );
  const mediaCookieSourceSupported = isMediaCookieSourceSupported(
    settings.mediaCookieSource,
    platform.os
  );
  const platformName =
    platform.os === 'macos'
      ? 'macOS'
      : platform.os === 'windows'
        ? 'Windows'
        : platform.os === 'linux'
      ? 'Linux'
          : t($ => $.settings.common.thisOs);
  const trayIconLabel =
    platform.os === 'macos'
      ? t($ => $.settings.lookAndFeel.menuBarIcon)
      : platform.os === 'linux'
        ? t($ => $.settings.lookAndFeel.statusIndicatorIcon)
        : t($ => $.settings.lookAndFeel.systemTrayIcon);
  const trayIconDescription =
    platform.os === 'macos'
      ? t($ => $.settings.lookAndFeel.macosTrayDescription)
      : platform.os === 'windows'
        ? t($ => $.settings.lookAndFeel.windowsTrayDescription)
        : platform.os === 'linux'
          ? t($ => $.settings.lookAndFeel.linuxTrayDescription)
          : t($ => $.settings.lookAndFeel.defaultTrayDescription);
  const userAgentMenuRef = useRef<HTMLDivElement>(null);
  const settingsScrollRef = useRef<HTMLDivElement>(null);
  const pendingScrollSectionRef = useRef<string | null>(null);
  const [isUserAgentMenuOpen, setIsUserAgentMenuOpen] = useState(false);
  const browserCookieAccessRequestIdRef = useRef(0);
  const [browserCookieAccessStatus, setBrowserCookieAccessStatus] = useState<
    | { state: 'idle' }
    | { state: 'checking' }
    | { state: 'accessible' | 'permissionDenied' | 'locked' | 'notFound'; browser: string }
    | { state: 'error'; message: string }
  >({ state: 'idle' });
  const setActiveSettingsTab = settings.setActiveSettingsTab;
  const activeMediaCookieProfilePath = settings.mediaCookieSource !== 'none'
    ? settings.mediaCookieBrowserProfiles[settings.mediaCookieSource] ?? ''
    : '';

  useEffect(() => {
    browserCookieAccessRequestIdRef.current += 1;
    setBrowserCookieAccessStatus({ state: 'idle' });
    return () => {
      browserCookieAccessRequestIdRef.current += 1;
    };
  }, [settings.mediaCookieSource, activeMediaCookieProfilePath]);

  useEffect(() => {
    const targetSectionId = pendingScrollSectionRef.current;
    pendingScrollSectionRef.current = null;
    const prefersReducedMotion = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (targetSectionId) {
      const frameId = window.requestAnimationFrame(() => {
        const element = document.getElementById(targetSectionId);
        if (element) {
          element.scrollIntoView?.({
            behavior: prefersReducedMotion ? 'auto' : 'smooth',
            block: 'start',
          });
          return;
        }
        settingsScrollRef.current?.scrollTo?.({ top: 0 });
      });
      return () => window.cancelAnimationFrame(frameId);
    }
    settingsScrollRef.current?.scrollTo?.({ top: 0 });
  }, [activeTab, networkSection]);

  const handleSelectSearchTab = useCallback(
    (tab: SettingsTab, options?: { networkSection?: NetworkSettingsSection; sectionId?: string }) => {
      pendingScrollSectionRef.current = options?.sectionId ?? null;
      if (tab === 'network' && options?.networkSection) {
        setNetworkSection(options.networkSection);
      }
      const sameDestination = tab === activeTab
        && (tab !== 'network' || !options?.networkSection || options.networkSection === networkSection);
      if (sameDestination) {
        const targetId = options?.sectionId;
        pendingScrollSectionRef.current = null;
        const prefersReducedMotion = typeof window.matchMedia === 'function'
          && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (targetId) {
          document.getElementById(targetId)?.scrollIntoView?.({
            behavior: prefersReducedMotion ? 'auto' : 'smooth',
            block: 'start',
          });
        } else {
          settingsScrollRef.current?.scrollTo?.({
            top: 0,
            behavior: prefersReducedMotion ? 'auto' : 'smooth',
          });
        }
        return;
      }
      setActiveSettingsTab(tab);
    },
    [activeTab, networkSection, setActiveSettingsTab]
  );

  useEffect(() => {
    try {
      window.localStorage.setItem('firelink-network-settings-section', networkSection);
    } catch {
      // Restricted WebViews may not expose local storage.
    }
  }, [networkSection]);

  // Local state for engine status
const [engineStatus, setEngineStatus] = useState<EngineStatusItem[] | null>(null);
const [expandedEngine, setExpandedEngine] = useState<string | null>(null);
const [isRecheckingEngines, setIsRecheckingEngines] = useState(false);
const [usenetRefreshToken, setUsenetRefreshToken] = useState(0);
const engineRunId = useRef(0);
  const [appVersion, setAppVersion] = useState('');
  const [extensionServerPort, setExtensionServerPort] = useState<number | null>(null);
  const [systemProxyStatus, setSystemProxyStatus] = useState<SystemProxyStatus>('idle');
  const [perServerConnectionsInput, setPerServerConnectionsInput] = useState(
    () => String(settings.perServerConnections)
  );
  const [maxConcurrentDownloadsInput, setMaxConcurrentDownloadsInput] = useState(
    () => String(settings.maxConcurrentDownloads)
  );
  const [maxAutomaticRetriesInput, setMaxAutomaticRetriesInput] = useState(
    () => String(settings.maxAutomaticRetries)
  );
  const [minimumNormalDownloadSpeedKiBInput, setMinimumNormalDownloadSpeedKiBInput] = useState(
    () => String(settings.minimumNormalDownloadSpeedKiB)
  );
  const [proxyPortInput, setProxyPortInput] = useState(() => String(settings.proxyPort));
  const [torrentMaxOpenFilesInput, setTorrentMaxOpenFilesInput] = useState(
    () => String(settings.torrentMaxOpenFiles)
  );
  const [torrentDhtMessageTimeoutInput, setTorrentDhtMessageTimeoutInput] = useState(
    () => String(settings.torrentDhtMessageTimeout)
  );
  const [torrentMaxConcurrentSeedsInput, setTorrentMaxConcurrentSeedsInput] = useState(
    () => String(settings.torrentMaxConcurrentSeeds)
  );
  const [torrentOverallUploadLimitInput, setTorrentOverallUploadLimitInput] = useState(
    () => settings.torrentOverallUploadLimit
  );
  const torrentMaxOpenFilesCommitRef = useRef(0);
  const torrentOverallUploadLimitCommitRef = useRef(0);

  useEffect(() => {
    setPerServerConnectionsInput(String(settings.perServerConnections));
  }, [settings.perServerConnections]);

  useEffect(() => {
    setMaxConcurrentDownloadsInput(String(settings.maxConcurrentDownloads));
  }, [settings.maxConcurrentDownloads]);

  useEffect(() => {
    setMaxAutomaticRetriesInput(String(settings.maxAutomaticRetries));
  }, [settings.maxAutomaticRetries]);

  useEffect(() => {
    setMinimumNormalDownloadSpeedKiBInput(String(settings.minimumNormalDownloadSpeedKiB));
  }, [settings.minimumNormalDownloadSpeedKiB]);

  useEffect(() => {
    setProxyPortInput(String(settings.proxyPort));
  }, [settings.proxyPort]);

  useEffect(() => {
    setTorrentMaxOpenFilesInput(String(settings.torrentMaxOpenFiles));
  }, [settings.torrentMaxOpenFiles]);

  useEffect(() => {
    setTorrentDhtMessageTimeoutInput(String(settings.torrentDhtMessageTimeout));
  }, [settings.torrentDhtMessageTimeout]);

  useEffect(() => {
    setTorrentMaxConcurrentSeedsInput(String(settings.torrentMaxConcurrentSeeds));
  }, [settings.torrentMaxConcurrentSeeds]);

  useEffect(() => {
    setTorrentOverallUploadLimitInput(settings.torrentOverallUploadLimit);
  }, [settings.torrentOverallUploadLimit]);

  // Local state for adding site login
  const [loginPattern, setLoginPattern] = useState('');
  const [loginUser, setLoginUser] = useState('');
  const [loginPass, setLoginPass] = useState('');
  const [loginError, setLoginError] = useState('');
  const [isSavingLogin, setIsSavingLogin] = useState(false);
  const saveLoginInFlight = useRef(false);
  const [loginFieldErrors, setLoginFieldErrors] = useState<{
    pattern?: string;
    username?: string;
    password?: string;
  }>({});

  // Toast notifications
  const { addToast } = useToast();
  const syncStartAtLogin = settings.syncStartAtLogin;

  useEffect(() => {
    if (settings.activeView !== 'settings' || activeTab !== 'lookandfeel') return;

    void syncStartAtLogin().catch(error => {
      addToast({
        message: t($ => $.settings.lookAndFeel.startAtLoginCheckFailed, {
          detail: error instanceof Error ? error.message : String(error)
        }),
        variant: 'error',
        isActionable: true
      });
    });
  }, [settings.activeView, activeTab, syncStartAtLogin, addToast, t]);

  const handleStartAtLoginChange = (enabled: boolean) => {
    void settings.setStartAtLogin(enabled).catch(error => {
      addToast({
        message: t($ => $.settings.lookAndFeel.startAtLoginUpdateFailed, {
          detail: error instanceof Error ? error.message : String(error)
        }),
        variant: 'error',
        isActionable: true
      });
    });
  };

  const handleOpenLoginItemsSettings = () => {
    void settings.openLoginItemsSettings().catch(error => {
      addToast({
        message: t($ => $.settings.lookAndFeel.startAtLoginSettingsFailed, {
          detail: error instanceof Error ? error.message : String(error)
        }),
        variant: 'error',
        isActionable: true
      });
    });
  };

  const showTorrentNetworkInputError = (error: unknown) => {
    addToast({
      message: t($ => $.settings.network.torrentNetworkInputInvalid, {
        detail: error instanceof Error ? error.message : String(error)
      }),
      variant: 'error',
      isActionable: true
    });
  };
  const commitTorrentMaxOpenFiles = (raw: string) => {
    const next = normalizeTorrentMaxOpenFiles(raw) ?? settings.torrentMaxOpenFiles;
    const requestId = ++torrentMaxOpenFilesCommitRef.current;
    setTorrentMaxOpenFilesInput(String(next));
    void settings.setTorrentMaxOpenFiles(next).catch(error => {
      if (requestId !== torrentMaxOpenFilesCommitRef.current) return;
      setTorrentMaxOpenFilesInput(String(useSettingsStore.getState().torrentMaxOpenFiles));
      addToast({
        message: t($ => $.settings.network.torrentMaxOpenFilesUpdateFailed, {
          detail: error instanceof Error ? error.message : String(error)
        }),
        variant: 'error',
        isActionable: true
      });
    });
  };
  const commitTorrentDhtMessageTimeout = (raw: string) => {
    const next = normalizeTorrentDhtMessageTimeout(raw)
      ?? settings.torrentDhtMessageTimeout
      ?? DEFAULT_TORRENT_DHT_MESSAGE_TIMEOUT;
    setTorrentDhtMessageTimeoutInput(String(next));
    settings.setTorrentDhtMessageTimeout(next);
  };
  const commitTorrentMaxConcurrentSeeds = (raw: string) => {
    const next = normalizeTorrentMaxConcurrentSeeds(raw)
      ?? settings.torrentMaxConcurrentSeeds
      ?? DEFAULT_TORRENT_MAX_CONCURRENT_SEEDS;
    setTorrentMaxConcurrentSeedsInput(String(next));
    settings.setTorrentMaxConcurrentSeeds(next);
  };
  const commitTorrentOverallUploadLimit = (raw: string) => {
    const trimmed = raw.trim();
    const normalized = trimmed ? (normalizeSpeedLimitForBackend(trimmed) ?? '') : '';
    if (trimmed && !normalized) {
      setTorrentOverallUploadLimitInput(settings.torrentOverallUploadLimit);
      addToast({
        message: t($ => $.settings.network.torrentOverallUploadLimitInvalid),
        variant: 'error',
        isActionable: true
      });
      return;
    }
    const requestId = ++torrentOverallUploadLimitCommitRef.current;
    setTorrentOverallUploadLimitInput(normalized);
    void settings.setTorrentOverallUploadLimit(normalized).catch(error => {
      if (requestId !== torrentOverallUploadLimitCommitRef.current) return;
      setTorrentOverallUploadLimitInput(useSettingsStore.getState().torrentOverallUploadLimit);
      addToast({
        message: t($ => $.settings.network.torrentOverallUploadLimitUpdateFailed, {
          detail: error instanceof Error ? error.message : String(error)
        }),
        variant: 'error',
        isActionable: true
      });
    });
  };
  const isCheckingForUpdates = useUpdateStore(state => state.isChecking);
  const [proxyTestState, setProxyTestState] = useState<
    | { status: 'idle' }
    | { status: 'testing' }
    | { status: 'ok'; latencyMs: number | null; detail: string }
    | { status: 'error'; detail: string }
  >({ status: 'idle' });

  const proxyTestRequestIdRef = useRef(0);
  useEffect(() => {
    proxyTestRequestIdRef.current += 1;
    setProxyTestState({ status: 'idle' });
  }, [settings.proxyMode, settings.proxyHost, settings.proxyPort]);
  useEffect(() => () => {
    proxyTestRequestIdRef.current += 1;
  }, []);

  const handleTestProxy = async () => {
    const requestId = ++proxyTestRequestIdRef.current;
    setProxyTestState({ status: 'testing' });
    try {
      const targetProxy = settings.proxyMode === 'custom'
        ? normalizeCustomProxy(settings.proxyHost, settings.proxyPort)
        : settings.proxyMode === 'system'
          ? await invoke('get_system_proxy')
          : null;
      if (proxyTestRequestIdRef.current !== requestId) return;
      if (!targetProxy) {
        setProxyTestState({
          status: 'error',
          detail: settings.proxyMode === 'system'
            ? t($ => $.settings.network.noSystemProxy)
            : t($ => $.settings.network.invalidCustomProxy),
        });
        return;
      }
      const result = await invoke('test_proxy_connection', { proxy: targetProxy });
      if (proxyTestRequestIdRef.current !== requestId) return;
      if (result.ok) {
        setProxyTestState({ status: 'ok', latencyMs: result.latencyMs, detail: result.detail });
      } else {
        setProxyTestState({ status: 'error', detail: result.detail });
      }
    } catch (error) {
      if (proxyTestRequestIdRef.current !== requestId) return;
      setProxyTestState({
        status: 'error',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const manualUpdateStatus = useUpdateStore(state => state.status);
  const checkForUpdatesAction = useUpdateStore(state => state.checkForUpdates);
  const reviewUpdate = useUpdateStore(state => state.openModal);

useEffect(() => {
getVersion().then(setAppVersion).catch(() => undefined);
}, []);

useEffect(() => {
  if (settings.activeView !== 'settings' || activeTab !== 'integrations') return;

  let active = true;
  const refresh = () => {
    invoke('get_extension_server_port')
      .then(port => {
        if (active) setExtensionServerPort(port);
      })
      .catch(() => {
        if (active) setExtensionServerPort(null);
      });
  };
  refresh();
  const timer = window.setInterval(refresh, 3000);
  return () => {
    active = false;
    window.clearInterval(timer);
  };
}, [settings.activeView, activeTab]);

useEffect(() => {
  if (settings.activeView !== 'settings' || activeTab !== 'network' || settings.proxyMode !== 'system') {
    setSystemProxyStatus('idle');
    return;
  }

  let active = true;
  setSystemProxyStatus('checking');
  invoke('get_system_proxy')
    .then(proxy => {
      if (active) setSystemProxyStatus(typeof proxy === 'string' && proxy.trim() ? 'detected' : 'none');
    })
    .catch(() => {
      if (active) setSystemProxyStatus('error');
    });

  return () => {
    active = false;
  };
}, [settings.activeView, settings.proxyMode, activeTab]);

const runEngineChecks = useCallback((force = false) => {
const runId = ++engineRunId.current;
const cached = engineChecks
.map(check => engineStatusCache.get(check.kind))
.filter((item): item is EngineStatusItem => Boolean(item));
setEngineStatus(force ? [] : cached);
setExpandedEngine(null);

const checksToRun = force
? engineChecks
: engineChecks.filter(check => !engineStatusCache.has(check.kind));

if (checksToRun.length === 0) {
setIsRecheckingEngines(false);
return;
}

setIsRecheckingEngines(true);
let remaining = checksToRun.length;

checksToRun.forEach(check => {
runEngineStatusCheck(check, force)
.then(item => {
if (engineRunId.current === runId) {
setEngineStatus(current => upsertEngineStatus(current ?? [], item));
}
})
.finally(() => {
remaining -= 1;
if (remaining === 0 && engineRunId.current === runId) {
setIsRecheckingEngines(false);
}
});
});
}, []);

// Fetch engine status when Engine tab is opened
useEffect(() => {
if (settings.activeView === 'settings' && activeTab === 'engine') {
runEngineChecks(false);
}
}, [settings.activeView, activeTab, runEngineChecks]);

  const showToast = (msg: string, variant: ToastVariant = 'info') => {
    addToast({ message: msg, variant });
  };

  const openExternalUrl = async (url: string, label: string) => {
    try {
      await openUrl(url);
    } catch (error) {
      showToast(t($ => $.settings.common.externalOpenFailed, { label, detail: String(error) }), 'error');
    }
  };

  const findEngine = (kind: string) => engineStatus?.find(e => e.kind === kind) ?? null;

  const renderEngineStatus = (item: EngineStatusItem | null) => {
    if (!item) return <span className="text-text-muted font-medium">{t($ => $.settings.common.checking)}</span>;
    if (item.ready) return <span className="text-green-500 font-medium">{t($ => $.settings.common.ready)}</span>;
    return <span className="text-red-500 font-medium">{t($ => $.settings.common.errorMissing)}</span>;
  };

  const renderEngineVersion = (item: EngineStatusItem | null) => {
    if (!item) return t($ => $.settings.common.checking);
    if (item.version) return item.version;
    if (item.error) return `${t($ => $.settings.common.error)}: ${item.error.length > 80 ? item.error.substring(0, 80) + '…' : item.error}`;
    return t($ => $.addDownloads.unknown);
  };

  const renderEngineDetails = (item: EngineStatusItem | null) => {
    if (!item || item.ready || (!item.error && !item.remediation_hint && !item.stderr_tail)) return null;
    const isExpanded = expandedEngine === item.kind;
    return (
      <>
        <button
          onClick={() => setExpandedEngine(isExpanded ? null : item.kind)}
          className="text-accent text-[11px] font-medium hover:underline mt-1"
        >
          {isExpanded ? t($ => $.settings.common.hideTechnicalDetails) : t($ => $.settings.common.showTechnicalDetails)}
        </button>
        {isExpanded && (
          <div className="mt-2 p-2 bg-bg-modal rounded text-[11px] font-mono text-text-muted space-y-1 leading-relaxed">
            {item.resolved_path && <p>{t($ => $.settings.common.binary)}: {item.resolved_path}</p>}
            {item.expected_sidecar && <p>{t($ => $.settings.common.expected)}: {item.expected_sidecar}</p>}
            {item.error && <p className="text-red-400">{t($ => $.settings.common.error)}: {item.error}</p>}
            {item.remediation_hint && <p className="text-yellow-500">{t($ => $.settings.common.tip)}: {item.remediation_hint}</p>}
            {item.stderr_tail && <details><summary className="cursor-pointer text-text-muted">{t($ => $.settings.common.stderr)}</summary><pre className="mt-1 whitespace-pre-wrap">{item.stderr_tail}</pre></details>}
            {item.daemon_alive != null && <p>{t($ => $.settings.common.daemonProcessAlive)}: {String(item.daemon_alive)}</p>}
            {item.rpc_ready != null && <p>{t($ => $.settings.common.rpcReady)}: {String(item.rpc_ready)}</p>}
            {item.rpc_port != null && <p>{t($ => $.settings.common.rpcPort)}: {item.rpc_port}</p>}
            {item.last_stderr_tail && <details><summary className="cursor-pointer text-text-muted">{t($ => $.settings.common.daemonStderr)}</summary><pre className="mt-1 whitespace-pre-wrap">{item.last_stderr_tail}</pre></details>}
            {item.expects_internal_dir === true && <p>{t($ => $.settings.common.packaging)}</p>}
            {item.has_internal_dir === true && <p>{t($ => $.settings.common.internalDirectoryFound)}: true</p>}
            {item.has_python_framework != null && <p>{t($ => $.settings.common.pythonRuntimeFound)}: {String(item.has_python_framework)}</p>}
          </div>
        )}
      </>
    );
  };

  const handleCheckForUpdates = async () => {
    await checkForUpdatesAction({
      untrustedReleaseUrl: t($ => $.settings.common.updateUntrustedReleaseUrl),
      unexpectedResponse: t($ => $.settings.common.updateUnexpectedResponse),
      checkFailed: detail => t($ => $.settings.common.updateFailed, { detail }),
      installFailed: detail => t($ => $.settings.common.updateInstallFailed, { detail }),
    });
  };

  const handleBrowseCategory = async (category: string) => {
    const currentPath = settings.categoryDirectoryOverrides[category] || settings.baseDownloadFolder;
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        defaultPath: currentPath.startsWith('~') ? undefined : currentPath
      });
      if (selected && typeof selected === 'string') {
        const approvedPath = await settings.approveDownloadRoot(selected);
        settings.setCategoryDirectoryOverride(category, approvedPath);
      }
    } catch (e) {
      console.error(`Failed to select folder for ${category}:`, e);
    }
  };

  const handleBrowseBase = async () => {
    try {
      const base = await open({
        directory: true,
        multiple: false,
        defaultPath: settings.baseDownloadFolder.startsWith('~')
          ? undefined
          : settings.baseDownloadFolder
      });
      if (base && typeof base === 'string') {
        const approvedBase = await settings.approveDownloadRoot(base);
        try {
          if (settings.categorySubfoldersEnabled) {
            const safeSubfolders = Object.fromEntries(
              DOWNLOAD_CATEGORIES.map(category => [
                category,
                normalizeCategorySubfolder(
                  Object.prototype.hasOwnProperty.call(settings.categorySubfolders, category)
                    ? settings.categorySubfolders[category]
                    : DEFAULT_CATEGORY_SUBFOLDERS[category],
                  DEFAULT_CATEGORY_SUBFOLDERS[category]
                )
              ])
            );
            await invoke('create_category_directories', {
              baseFolder: approvedBase,
              subfolders: safeSubfolders
            });
          }
        } catch (e) {
          console.error("Failed to create directories on disk:", e);
          showToast(t($ => $.settings.locations.baseFolderCreateFailed, { detail: String(e) }), 'warning');
          return;
        }
        settings.setBaseDownloadFolder(approvedBase);
        showToast(t($ => $.settings.locations.baseFolderUpdated), 'success');
      }
    } catch (e) {
      console.error("Failed to browse base path:", e);
    }
  };

  const handleBrowseMediaCookieFile = async () => {
    try {
      const selected = await open({
        directory: false,
        multiple: false,
        defaultPath: settings.mediaCookieFile || undefined,
        filters: [{ name: 'Netscape cookies', extensions: ['txt', 'cookies', 'cookie'] }]
      });
      if (selected && typeof selected === 'string') {
        settings.setMediaCookieFile(selected);
      }
    } catch (e) {
      console.error('Failed to select media cookie file:', e);
    }
  };

  const handleBrowseMediaCookieBrowserProfile = async () => {
    const browser = settings.mediaCookieSource;
    if (browser === 'none'
      || !mediaCookieSourceSupported
      || !mediaCookieSourceOptions.some(option => option.value === browser)) return;
    try {
      const selected = await open({
        directory: browser !== 'safari',
        multiple: false,
        defaultPath: settings.mediaCookieBrowserProfiles[browser] || undefined
      });
      if (selected && typeof selected === 'string') {
        settings.setMediaCookieBrowserProfile(browser, selected);
      }
    } catch {
      console.error('Failed to select media browser profile folder.');
    }
  };

  const handleCheckBrowserCookieAccess = async () => {
    const browser = settings.mediaCookieSource;
    if (browser === 'none' || !mediaCookieSourceSupported) return;
    const requestId = browserCookieAccessRequestIdRef.current + 1;
    browserCookieAccessRequestIdRef.current = requestId;
    setBrowserCookieAccessStatus({ state: 'checking' });
    try {
      const result = await invoke('check_media_cookie_browser_access', {
        cookieBrowser: browser,
        cookieBrowserProfile: settings.mediaCookieBrowserProfiles[browser]?.trim() || null
      });
      if (browserCookieAccessRequestIdRef.current !== requestId) return;
      setBrowserCookieAccessStatus({ state: result.state, browser: result.browser });
    } catch (error) {
      if (browserCookieAccessRequestIdRef.current !== requestId) return;
      const rawMessage = error instanceof Error ? error.message : String(error);
      if (isMediaCookiePermissionDeniedError(rawMessage)) {
        setBrowserCookieAccessStatus({ state: 'permissionDenied', browser });
        return;
      }
      setBrowserCookieAccessStatus({
        state: 'error',
        message: isInvalidMediaCookieBrowserProfileError(rawMessage)
          ? t($ => $.addDownloads.cookieBrowserProfileInvalid)
          : rawMessage
      });
    }
  };

  const handleOpenBrowserCookieAccessSettings = async () => {
    try {
      await invoke('open_browser_cookie_access_settings');
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 'error');
    }
  };

  const handleAddLogin = async () => {
    if (saveLoginInFlight.current) return;
    const fieldErrors: typeof loginFieldErrors = {};
    if (!loginPattern.trim()) {
      fieldErrors.pattern = t($ => $.settings.siteLogins.urlPatternRequired);
    } else if (/\s/.test(loginPattern.trim())) {
      fieldErrors.pattern = t($ => $.settings.siteLogins.urlPatternWhitespace);
    }
    if (!loginUser.trim()) {
      fieldErrors.username = t($ => $.settings.siteLogins.usernameRequired);
    }
    if (!loginPass) {
      fieldErrors.password = t($ => $.settings.siteLogins.passwordRequired);
    }
    if (Object.keys(fieldErrors).length > 0) {
      setLoginFieldErrors(fieldErrors);
      setLoginError('');
      return;
    }
    setLoginFieldErrors({});
    const id = crypto.randomUUID();

    if (!settings.keychainAccessReady) {
      settings.setShowKeychainModal(true);
      setLoginError(t($ => $.settings.siteLogins.accessBeforeSave));
      return;
    }
    saveLoginInFlight.current = true;
    setIsSavingLogin(true);
    try {
      await runSettingsPersistenceTransaction(async () => {
        await invoke('save_site_login', {
          id,
          urlPattern: loginPattern.trim(),
          username: loginUser.trim(),
          password: loginPass
        });
        settings.addSiteLogin({
          id,
          urlPattern: loginPattern.trim(),
          username: loginUser.trim()
        });
      });
    } catch (e) {
      console.error("Failed to save site login:", e);
      if (String(e).includes('Credential-store access')) {
        settings.setKeychainAccessReady(false);
        settings.setShowKeychainModal(true);
        setLoginError(t($ => $.settings.siteLogins.accessBeforeSave));
        return;
      }
      setLoginError(t($ => $.settings.siteLogins.saveFailed));
      return;
    } finally {
      saveLoginInFlight.current = false;
      setIsSavingLogin(false);
    }

    setLoginPattern('');
    setLoginUser('');
    setLoginPass('');
    setLoginError('');
    showToast(t($ => $.settings.siteLogins.addedCredential), 'success');
  };

  const copyToken = async () => {
    try {
      await writeClipboardSecret(settings.extensionPairingToken);
      showToast(t($ => $.settings.integrations.tokenCopied), 'success');
    } catch (error) {
      showToast(t($ => $.settings.integrations.tokenCopyFailed, { detail: String(error) }), 'error');
    }
  };

  const tabLabels: Record<SettingsTab, string> = {
    downloads: t($ => $.settings.tabs.downloads),
    lookandfeel: t($ => $.settings.tabs.lookAndFeel),
    network: t($ => $.settings.tabs.network),
    locations: t($ => $.settings.tabs.locations),
    sitelogins: t($ => $.settings.tabs.siteLogins),
    power: t($ => $.settings.tabs.power),
    engine: t($ => $.settings.tabs.engine),
    integrations: t($ => $.settings.tabs.integrations),
    about: t($ => $.settings.tabs.about),
  };
  const activeTabLabel = tabLabels[activeTab] ?? t($ => $.settings.tabs.downloads);
  const categoryLabel = (category: string) => {
    switch (category) {
      case 'Musics': return t($ => $.navigation.categories.musics);
      case 'Movies': return t($ => $.navigation.categories.movies);
      case 'Compressed': return t($ => $.navigation.categories.compressed);
      case 'Documents': return t($ => $.navigation.categories.documents);
      case 'Pictures': return t($ => $.navigation.categories.pictures);
      case 'Applications': return t($ => $.navigation.categories.applications);
      case 'Torrents': return t($ => $.navigation.categories.torrents);
      default: return t($ => $.navigation.categories.other);
    }
  };
  const languageOptions = [
    { value: 'system', label: t($ => $.settings.lookAndFeel.languageSystem) },
    { value: 'en', label: t($ => $.settings.lookAndFeel.languageEnglish) },
    { value: 'zh-CN', label: t($ => $.settings.lookAndFeel.languageChinese) },
    { value: 'he', label: t($ => $.settings.lookAndFeel.languageHebrew) },
    { value: 'fa', label: t($ => $.settings.lookAndFeel.languagePersian) },
    { value: 'uk', label: t($ => $.settings.lookAndFeel.languageUkrainian) },
    { value: 'ru', label: t($ => $.settings.lookAndFeel.languageRussian) },
  ] as const;
  const calendarOptions = [
    { value: 'gregorian', label: t($ => $.settings.lookAndFeel.calendarGregorian) },
    { value: 'persian', label: t($ => $.settings.lookAndFeel.calendarPersian) },
    { value: 'hebrew', label: t($ => $.settings.lookAndFeel.calendarHebrew) },
  ] as const;
  const windowControlStyleOptions: Array<{ value: WindowControlStyle; label: string }> = [
    { value: 'auto', label: t($ => $.settings.lookAndFeel.windowControlStyleAutomatic) },
    { value: 'macos', label: t($ => $.settings.lookAndFeel.windowControlStyleMacos) },
    { value: 'windows', label: t($ => $.settings.lookAndFeel.windowControlStyleWindows) },
    { value: 'gnome', label: t($ => $.settings.lookAndFeel.windowControlStyleGnome) },
    { value: 'minimal', label: t($ => $.settings.lookAndFeel.windowControlStyleMinimal) },
  ];
  const fontFamilyOptions: Array<{ value: FontFamily; label: string }> = [
    { value: 'system', label: t($ => $.settings.lookAndFeel.fontFamilySystem) },
    { value: 'inter', label: t($ => $.settings.lookAndFeel.fontFamilyInter) },
    { value: 'outfit', label: t($ => $.settings.lookAndFeel.fontFamilyOutfit) },
    { value: 'vazirmatn', label: t($ => $.settings.lookAndFeel.fontFamilyVazirmatn) },
    { value: 'noto-sans-hebrew', label: t($ => $.settings.lookAndFeel.fontFamilyNotoSansHebrew) },
    { value: 'noto-sans-sc', label: t($ => $.settings.lookAndFeel.fontFamilyNotoSansSc) },
    { value: 'roboto', label: t($ => $.settings.lookAndFeel.fontFamilyRoboto) },
    { value: 'serif', label: t($ => $.settings.lookAndFeel.fontFamilySerif) },
    { value: 'monospace', label: t($ => $.settings.lookAndFeel.fontFamilyMonospace) },
  ];

  const TabButton = ({ type, icon: Icon, label }: { type: SettingsTab; icon: typeof Download; label: string }) => {
    const active = activeTab === type;
    return (
      <button
        type="button"
        data-active={active}
        aria-current={active ? 'page' : undefined}
        title={label}
        onClick={() => settings.setActiveSettingsTab(type)}
        className={`settings-tab-button flex min-w-0 flex-1 flex-col items-center justify-center px-1 text-center cursor-pointer ${
          active
            ? 'text-accent-foreground'
            : 'text-text-primary hover:bg-item-hover'
        }`}
      >
        <Icon size={16} strokeWidth={2} />
        <span className="settings-tab-label mt-1 w-full whitespace-nowrap font-medium">{label}</span>
      </button>
    );
  };

  return (
    <div className="settings-view flex-1 flex flex-col relative h-full overflow-hidden">
        {/* SwiftUI SettingsPaneContainer-style horizontal tab strip */}
        <div className="settings-toolbar">
          <WindowDragRegion />
          <div className={`settings-tab-strip flex items-stretch gap-1 ${
            isSidebarOnRight ? 'settings-tab-strip--sidebar-right' : ''
          }`}>
            {settingsTabs.map(tab => (
              <TabButton key={tab.type} {...tab} label={tabLabels[tab.type]} />
            ))}
          </div>
        </div>

        {/* Content Area */}
        <div ref={settingsScrollRef} className="settings-scroll flex-1 overflow-y-auto">
          <div className="settings-content-shell w-full">
            <div className={`w-full ${activeTab === 'network' ? 'settings-content--network' : 'max-w-[760px]'}`}>
            <div className="settings-header-row">
              <h1 className="settings-title text-text-primary">{activeTabLabel}</h1>
              <SettingsSearchBar
                tabLabels={tabLabels}
                onSelectTab={handleSelectSearchTab}
              />
            </div>
            <div key={activeTab} className="settings-page-transition">
            <div className={`settings-content ${activeTab === 'network' ? 'settings-content--network' : 'max-w-[760px]'}`}>

          {/* Downloads Pane */}
          {activeTab === 'downloads' && (
            <div className="settings-pane max-w-[760px]">
              <div className="mac-settings-group">
                <div className="mac-settings-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.downloads.defaultConnections)}</span>
                    <small>{t($ => $.settings.downloads.defaultConnectionsDescription)}</small>
                  </div>
                  <input
                    type="number" min="1" max="16"
                    value={perServerConnectionsInput}
                    onChange={(e) => {
                      const value = e.target.value;
                      setPerServerConnectionsInput(value);
                      if (value !== '' && Number.isFinite(Number(value))) {
                        settings.setPerServerConnections(Number(value));
                      }
                    }}
                    onBlur={(e) => commitBoundedIntegerInput(
                      e.target.value,
                      settings.perServerConnections,
                      1,
                      16,
                      settings.setPerServerConnections,
                      setPerServerConnectionsInput
                    )}
                    className="app-control w-24 text-center"
                  />
                </div>
                <div className="mac-settings-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.downloads.parallelDownloads)}</span>
                    <small>{t($ => $.settings.downloads.parallelDownloadsDescription)}</small>
                  </div>
                  <input
                    type="number" min="1" max="12"
                    value={maxConcurrentDownloadsInput}
                    onChange={(e) => {
                      const value = e.target.value;
                      setMaxConcurrentDownloadsInput(value);
                      if (value !== '' && Number.isFinite(Number(value))) {
                        settings.setMaxConcurrentDownloads(Number(value));
                      }
                    }}
                    onBlur={(e) => commitBoundedIntegerInput(
                      e.target.value,
                      settings.maxConcurrentDownloads,
                      1,
                      12,
                      settings.setMaxConcurrentDownloads,
                      setMaxConcurrentDownloadsInput
                    )}
                    className="app-control w-24 text-center"
                  />
                </div>
                <div className="mac-settings-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.downloads.automaticRetries)}</span>
                    <small>{t($ => $.settings.downloads.automaticRetriesDescription)}</small>
                  </div>
                  <input
                    type="number" min="0" max="10"
                    value={maxAutomaticRetriesInput}
                    onChange={(e) => {
                      const value = e.target.value;
                      setMaxAutomaticRetriesInput(value);
                      if (value !== '' && Number.isFinite(Number(value))) {
                        settings.setMaxAutomaticRetries(Number(value));
                      }
                    }}
                    onBlur={(e) => commitBoundedIntegerInput(
                      e.target.value,
                      settings.maxAutomaticRetries,
                      0,
                      10,
                      settings.setMaxAutomaticRetries,
                      setMaxAutomaticRetriesInput
                    )}
                    className="app-control w-24 text-center"
                    aria-label={t($ => $.settings.downloads.automaticRetries)}
                  />
                </div>
                <div className="mac-settings-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.downloads.minimumNormalDownloadSpeed)}</span>
                    <small>{t($ => $.settings.downloads.minimumNormalDownloadSpeedDescription)}</small>
                  </div>
                  <input
                    type="number" min="0" max="1048576"
                    value={minimumNormalDownloadSpeedKiBInput}
                    onChange={(event) => {
                      const value = event.target.value;
                      setMinimumNormalDownloadSpeedKiBInput(value);
                      if (value !== '' && Number.isFinite(Number(value))) {
                        settings.setMinimumNormalDownloadSpeedKiB(Number(value));
                      }
                    }}
                    onBlur={(event) => commitBoundedIntegerInput(
                      event.target.value,
                      settings.minimumNormalDownloadSpeedKiB,
                      0,
                      1048576,
                      settings.setMinimumNormalDownloadSpeedKiB,
                      setMinimumNormalDownloadSpeedKiBInput
                    )}
                    className="app-control w-24 text-center"
                    aria-label={t($ => $.settings.downloads.minimumNormalDownloadSpeed)}
                  />
                </div>
                <label className="mac-settings-row cursor-default">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.downloads.retryNotFoundErrors)}</span>
                    <small>{t($ => $.settings.downloads.retryNotFoundErrorsDescription)}</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.retryNotFoundErrors}
                    onChange={(event) => settings.setRetryNotFoundErrors(event.target.checked)}
                    className="mac-switch"
                  />
                </label>
                <label className="mac-settings-row cursor-default">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.downloads.adaptiveMirrorSelection)}</span>
                    <small>{t($ => $.settings.downloads.adaptiveMirrorSelectionDescription)}</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.adaptiveMirrorSelection}
                    onChange={(event) => settings.setAdaptiveMirrorSelection(event.target.checked)}
                    className="mac-switch"
                  />
                </label>
              </div>

              <div className="mac-settings-group">
                <label className="mac-settings-row cursor-default">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.downloads.systemNotification)}</span>
                    <small>{t($ => $.settings.downloads.systemNotificationDescription)}</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.showNotifications}
                    onChange={(e) => settings.setShowNotifications(e.target.checked)}
                    className="mac-switch"
                  />
                </label>
                <label className="mac-settings-row cursor-default">
                    <div className="settings-row-label">
                      <span>{t($ => $.settings.downloads.completionChime)}</span>
                      <small>{t($ => $.settings.downloads.completionChimeDescription)}</small>
                    </div>
                  <input
                    type="checkbox"
                    checked={settings.playCompletionSound}
                    onChange={(e) => settings.setPlayCompletionSound(e.target.checked)}
                    className="mac-switch"
                  />
                </label>
                <label className="mac-settings-row cursor-default">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.downloads.clipboardLinks)}</span>
                    <small>{t($ => $.settings.downloads.clipboardLinksDescription)}</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.autoAddClipboardLinks}
                    onChange={(e) => settings.setAutoAddClipboardLinks(e.target.checked)}
                    className="mac-switch"
                  />
                </label>
                <label className="mac-settings-row cursor-default">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.downloads.autoStartDownloads)}</span>
                    <small>{t($ => $.settings.downloads.autoStartDownloadsDescription)}</small>
                    {settings.askWhereToSaveEachFile && (
                      <small className="text-orange-400">
                        {t($ => $.settings.downloads.autoStartDownloadsDisabledByAskWhereToSave)}
                      </small>
                    )}
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.autoStartDownloads}
                    onChange={(e) => settings.setAutoStartDownloads(e.target.checked)}
                    className="mac-switch"
                  />
                </label>
              </div>

              <MediaDefaultsSettingsCard
                defaults={settings.mediaDefaults}
                onUpdate={(partial) => settings.setMediaDefaults(partial)}
              />
            </div>
          )}

          {/* Look & Feel Pane */}
          {activeTab === 'lookandfeel' && (
            <div className="settings-pane max-w-[760px]">
              <h2 className="settings-section-title">{t($ => $.settings.lookAndFeel.appTheme)}</h2>
              <div className="mac-settings-group">
                <div className="mac-settings-row settings-choice-row">
                  <span className="text-[13px] text-text-primary pt-0.5">{t($ => $.settings.lookAndFeel.theme)}</span>
                  <div className="theme-option-grid" role="radiogroup" aria-label={t($ => $.settings.lookAndFeel.ariaLabel)}>
                    {[
                      { value: 'system', label: t($ => $.settings.lookAndFeel.system), colors: ['#f4f4f5', '#252525'] },
                      { value: 'light', label: t($ => $.settings.lookAndFeel.light), colors: ['#ffffff', '#e9e9ec'] },
                      { value: 'dark', label: t($ => $.settings.lookAndFeel.dark), colors: ['#1a1a1a', '#292929'] },
                      { value: 'dracula', label: t($ => $.settings.lookAndFeel.dracula), colors: ['#282a36', '#ff79c6'] },
                      { value: 'nord', label: t($ => $.settings.lookAndFeel.nord), colors: ['#2e3440', '#88c0d0'] },
                    ].map(({ value, label, colors }) => (
                      <label
                        key={value}
                        className="theme-option"
                        data-active={settings.theme === value}
                      >
                        <input
                          type="radio"
                          name="app-theme"
                          checked={settings.theme === value}
                          onChange={() => settings.setTheme(value as typeof settings.theme)}
                        />
                        <span className="theme-option-preview" aria-hidden="true">
                          <span style={{ background: colors[0] }} />
                          <span style={{ background: colors[1] }} />
                        </span>
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <p className="settings-group-footer">{t($ => $.settings.lookAndFeel.systemAppearance, { platform: platformName })}</p>
              </div>

              <h2 className="settings-section-title">{t($ => $.settings.lookAndFeel.display)}</h2>
              <div className="mac-settings-group">
                <div className="mac-settings-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.lookAndFeel.fontFamily)}</span>
                    <small>{t($ => $.settings.lookAndFeel.fontFamilyDescription)}</small>
                  </div>
                  <select
                    value={settings.fontFamily}
                    onChange={(event) => settings.setFontFamily(event.target.value as FontFamily)}
                    className="app-control w-60"
                  >
                    {fontFamilyOptions.map(option => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </div>
                <div className="mac-settings-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.lookAndFeel.fontSize)}</span>
                    <small>{t($ => $.settings.lookAndFeel.fontSizeDescription)}</small>
                  </div>
                  <select
                    value={settings.appFontSize}
                    onChange={(e) => settings.setAppFontSize(e.target.value as AppFontSize)}
                    className="app-control w-40"
                  >
                    <option value="small">{t($ => $.settings.lookAndFeel.small)}</option>
                    <option value="standard">{t($ => $.settings.lookAndFeel.standard)}</option>
                    <option value="large">{t($ => $.settings.lookAndFeel.large)}</option>
                  </select>
                </div>
                <div className="mac-settings-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.lookAndFeel.listDensity)}</span>
                    <small>{t($ => $.settings.lookAndFeel.listDensityDescription)}</small>
                  </div>
                  <select
                    value={settings.listRowDensity}
                    onChange={(e) => settings.setListRowDensity(e.target.value as ListRowDensity)}
                    className="app-control w-40"
                  >
                    <option value="compact">{t($ => $.settings.lookAndFeel.compact)}</option>
                    <option value="standard">{t($ => $.settings.lookAndFeel.comfortable)}</option>
                    <option value="relaxed">{t($ => $.settings.lookAndFeel.relaxed)}</option>
                  </select>
                </div>
              </div>

              <h2 className="settings-section-title">{t($ => $.settings.lookAndFeel.languageAndRegion)}</h2>
              <div className="mac-settings-group">
                <div className="mac-settings-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.lookAndFeel.language)}</span>
                    <small>{t($ => $.settings.lookAndFeel.languageDescription)}</small>
                  </div>
                  <select
                    value={settings.language}
                    onChange={(event) => settings.setLanguage(event.target.value as typeof settings.language)}
                    className="app-control w-60"
                  >
                    {languageOptions.map(option => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </div>
                <div className="mac-settings-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.lookAndFeel.calendar)}</span>
                    <small>{t($ => $.settings.lookAndFeel.calendarDescription)}</small>
                  </div>
                  <select
                    value={settings.calendarPreference}
                    onChange={(event) => settings.setCalendarPreference(event.target.value as typeof settings.calendarPreference)}
                    className="app-control w-60"
                  >
                    {calendarOptions.map(option => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              <h2 className="settings-section-title">{t($ => $.settings.lookAndFeel.windowControls)}</h2>
              <div className="mac-settings-group">
                <div className="mac-settings-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.lookAndFeel.windowControlStyle)}</span>
                    <small>{t($ => $.settings.lookAndFeel.windowControlsDescription)}</small>
                  </div>
                  <select
                    value={settings.windowControlStyle}
                    onChange={(event) => settings.setWindowControlStyle(event.target.value as WindowControlStyle)}
                    className="app-control w-60"
                  >
                    {windowControlStyleOptions.map(option => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              <h2 className="settings-section-title">{t($ => $.settings.lookAndFeel.layout)}</h2>
              <div className="mac-settings-group">
                <div className="mac-settings-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.lookAndFeel.sidebarPosition)}</span>
                    <small>{t($ => $.settings.lookAndFeel.sidebarPositionDescription)}</small>
                  </div>
                  <select
                    value={settings.sidebarPosition}
                    onChange={(event) => settings.setSidebarPosition(event.target.value as SidebarPosition)}
                    className="app-control w-60"
                  >
                    <option value="auto">{t($ => $.settings.lookAndFeel.sidebarPositionAutomatic)}</option>
                    <option value="left">{t($ => $.settings.lookAndFeel.sidebarPositionLeft)}</option>
                    <option value="right">{t($ => $.settings.lookAndFeel.sidebarPositionRight)}</option>
                  </select>
                </div>
              </div>

              <h2 className="settings-section-title">{t($ => $.settings.lookAndFeel.osIntegration)}</h2>
              <div className="mac-settings-group">
                {platform.os === 'macos' && (
                  <>
                    <label className="mac-settings-row cursor-default">
                      <div className="settings-row-label">
                        <span>{t($ => $.settings.lookAndFeel.dockBadge)}</span>
                        <small>{t($ => $.settings.lookAndFeel.dockBadgeDescription)}</small>
                      </div>
                      <input
                        type="checkbox"
                        checked={settings.showDockBadge}
                        onChange={(e) => settings.setShowDockBadge(e.target.checked)}
                        className="mac-switch"
                      />
                    </label>
                    <label className="mac-settings-row cursor-default">
                      <div className="settings-row-label">
                        <span>{t($ => $.settings.lookAndFeel.hideDockIconWhenClosed)}</span>
                        <small>{t($ => $.settings.lookAndFeel.hideDockIconWhenClosedDescription)}</small>
                      </div>
                      <input
                        type="checkbox"
                        checked={settings.hideDockIconWhenClosed}
                        onChange={(e) => settings.setHideDockIconWhenClosed(e.target.checked)}
                        className="mac-switch"
                      />
                    </label>
                  </>
                )}
                <div className="mac-settings-row">
                  <div className="settings-row-label">
                    <span id="start-at-login-label">{t($ => $.settings.lookAndFeel.startAtLogin)}</span>
                    <small id="start-at-login-description">
                      {settings.startAtLoginSupported
                        ? t($ => $.settings.lookAndFeel.startAtLoginDescription)
                        : t($ => $.settings.lookAndFeel.startAtLoginUnsupported)}
                    </small>
                    {settings.startAtLoginRequiresApproval && (
                      <small id="start-at-login-approval" className="text-yellow-500">
                        {t($ => $.settings.lookAndFeel.startAtLoginRequiresApproval)}
                      </small>
                    )}
                  </div>
                  <div className="flex flex-col items-end gap-1">
                    <input
                      type="checkbox"
                      checked={settings.startAtLogin}
                      onChange={(e) => handleStartAtLoginChange(e.target.checked)}
                      disabled={!settings.startAtLoginSupported || settings.startAtLoginSyncState === 'syncing'}
                      aria-labelledby="start-at-login-label"
                      aria-describedby="start-at-login-description"
                      aria-busy={settings.startAtLoginSyncState === 'syncing'}
                      className="mac-switch"
                    />
                    {settings.startAtLoginRequiresApproval && (
                      <button
                        type="button"
                        onClick={handleOpenLoginItemsSettings}
                        disabled={!settings.startAtLoginSupported || settings.startAtLoginSyncState === 'syncing'}
                        className="app-button px-2 py-1 text-[11px] text-text-secondary hover:text-text-primary disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {t($ => $.settings.lookAndFeel.openLoginItemsSettings)}
                      </button>
                    )}
                  </div>
                </div>
                <label className="mac-settings-row cursor-default">
                  <div className="settings-row-label">
                    <span>{trayIconLabel}</span>
                    <small>
                      {trayIconDescription}
                      {settings.startAtLogin
                        ? ` ${t($ => $.settings.lookAndFeel.trayRequiredForStartAtLogin)}`
                        : ''}
                      {platform.os === 'macos' && settings.hideDockIconWhenClosed
                        ? ` ${t($ => $.settings.lookAndFeel.trayRequiredForMenuBarOnly)}`
                        : ''}
                    </small>
                  </div>
                  <input
                    type="checkbox"
                    checked={
                      settings.showMenuBarIcon
                      || settings.startAtLogin
                      || (platform.os === 'macos' && settings.hideDockIconWhenClosed)
                    }
                    onChange={(e) => settings.setShowMenuBarIcon(e.target.checked)}
                    disabled={
                      settings.startAtLogin
                      || (platform.os === 'macos' && settings.hideDockIconWhenClosed)
                    }
                    className="mac-switch"
                  />
                </label>
              </div>
            </div>
          )}

          {/* Network Pane */}
          {activeTab === 'network' && (
            <div className="settings-pane settings-network-pane">
              <nav className="network-settings-tabs" role="tablist" aria-label={t($ => $.settings.tabs.network)}>
                {networkSettingsSections.map(section => {
                  const label = section === 'general'
                    ? t($ => $.settings.network.proxy)
                    : section === 'discovery'
                      ? t($ => $.settings.network.torrentTabs.discovery)
                      : section === 'connection'
                        ? t($ => $.settings.network.torrentTabs.connection)
                        : section === 'limits'
                          ? t($ => $.settings.network.torrentTabs.limits)
                          : t($ => $.settings.network.torrentTabs.advanced);
                  return (
                    <button
                      key={section}
                      type="button"
                      role="tab"
                      aria-selected={networkSection === section}
                      aria-controls={`network-settings-panel-${section}`}
                      tabIndex={networkSection === section ? 0 : -1}
                      className="network-settings-tab"
                      onClick={() => setNetworkSection(section)}
                      onKeyDown={event => {
                        const index = networkSettingsSections.indexOf(section);
                        const nextIndex = (event.key === (isRtl ? 'ArrowLeft' : 'ArrowRight'))
                          ? (index + 1) % networkSettingsSections.length
                          : event.key === (isRtl ? 'ArrowRight' : 'ArrowLeft')
                            ? (index - 1 + networkSettingsSections.length) % networkSettingsSections.length
                            : event.key === 'Home' ? 0 : event.key === 'End' ? networkSettingsSections.length - 1 : -1;
                        if (nextIndex < 0) return;
                        event.preventDefault();
                        const next = networkSettingsSections[nextIndex];
                        setNetworkSection(next);
                        window.setTimeout(() => document.getElementById(`network-settings-tab-${next}`)?.focus(), 0);
                      }}
                      id={`network-settings-tab-${section}`}
                    >
                      {label}
                    </button>
                  );
                })}
              </nav>

              <div id="network-settings-panel-general" className="settings-network-panel" role="tabpanel" aria-labelledby="network-settings-tab-general" hidden={networkSection !== 'general'} tabIndex={0}>
                <h2 className="settings-section-title settings-network-section-title">{t($ => $.settings.network.proxy)}</h2>
                <div className="mac-settings-group">
                  <div className="mac-settings-row settings-network-row settings-choice-row">
                    <div className="settings-row-label">
                      <span>{t($ => $.settings.network.mode)}</span>
                      <small>{t($ => $.settings.network.modeDescription)}</small>
                    </div>
                    <div className="settings-radio-group">
                      {[
                        ['none', t($ => $.settings.network.noProxy)],
                        ['system', t($ => $.settings.network.systemProxy)],
                        ['custom', t($ => $.settings.network.customProxy)],
                      ].map(([value, label]) => (
                        <label key={value}>
                          <input
                            type="radio"
                            name="proxy-mode"
                            checked={settings.proxyMode === value}
                            onChange={() => settings.setProxyMode(value as typeof settings.proxyMode)}
                          />
                          <span>{label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                  {settings.proxyMode === 'custom' && (
                    <>
                      <div className="mac-settings-row settings-network-row">
                        <div className="settings-row-label">
                          <span>{t($ => $.settings.network.proxyHost)}</span>
                          <small>{t($ => $.settings.network.proxyHostDescription)}</small>
                        </div>
                        <input
                          type="text"
                          value={settings.proxyHost}
                          onChange={(e) => settings.setProxyHost(e.target.value)}
                          placeholder={t($ => $.settings.network.proxyHostPlaceholder)}
                          className="app-control settings-network-input font-mono"
                        />
                      </div>
                      <div className="mac-settings-row settings-network-row">
                        <div className="settings-row-label">
                          <span>{t($ => $.settings.network.proxyPort)}</span>
                          <small>{t($ => $.settings.network.proxyPortDescription)}</small>
                        </div>
                        <input
                          type="number" min="1" max="65535"
                          value={proxyPortInput}
                          onChange={(e) => {
                            const value = e.target.value;
                            setProxyPortInput(value);
                            if (value !== '' && Number.isFinite(Number(value))) {
                              settings.setProxyPort(Number(value));
                            }
                          }}
                          onBlur={(e) => commitBoundedIntegerInput(
                            e.target.value,
                            settings.proxyPort,
                            1,
                            65535,
                            settings.setProxyPort,
                            setProxyPortInput
                          )}
                          className="app-control settings-port-input text-center"
                        />
                      </div>
                    </>
                  )}
                  {settings.proxyMode !== 'none' && (
                    <>
                      <div className="mac-settings-row settings-network-row">
                        <div className="settings-row-label">
                          <span>{t($ => $.settings.network.proxyBypass)}</span>
                          <small>{t($ => $.settings.network.proxyBypassDescription)}</small>
                        </div>
                        <input
                          type="text"
                          dir="ltr"
                          value={settings.proxyBypass}
                          onChange={(e) => settings.setProxyBypass(e.target.value)}
                          placeholder={t($ => $.settings.network.proxyBypassPlaceholder)}
                          aria-label={t($ => $.settings.network.proxyBypass)}
                          className="app-control settings-network-input font-mono"
                        />
                      </div>
                      <div className="mac-settings-row settings-network-row">
                        <div className="settings-row-label">
                          <span>{t($ => $.settings.network.testProxy)}</span>
                          {proxyTestState.status === 'ok' && (
                            <small className="text-emerald-500">
                              {t($ => $.settings.network.proxyTestSuccess, { ms: proxyTestState.latencyMs ?? 0 })}
                            </small>
                          )}
                          {proxyTestState.status === 'error' && (
                            <small className="text-red-400">
                              {proxyTestState.detail || t($ => $.settings.network.proxyTestFailed)}
                            </small>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={proxyTestState.status === 'testing'}
                          onClick={() => void handleTestProxy()}
                          className="app-button px-3 py-1.5 text-xs"
                        >
                          {proxyTestState.status === 'testing'
                            ? t($ => $.settings.network.testingProxy)
                            : t($ => $.settings.network.testProxy)}
                        </button>
                      </div>
                    </>
                  )}
                  <p className="settings-group-footer">
                    {settings.proxyMode === 'none' && t($ => $.settings.network.noProxyDescription)}
                    {settings.proxyMode === 'system' && t($ => $.settings.network.systemProxyDescription, { platform: platform.os === 'macos' ? 'macOS' : platform.os === 'windows' ? 'Windows' : 'desktop' })}
                    {settings.proxyMode === 'custom' && (normalizeCustomProxy(settings.proxyHost, settings.proxyPort)
                      ? t($ => $.settings.network.customProxyDescription)
                      : settings.proxyHost
                        ? t($ => $.settings.network.invalidCustomProxy)
                        : t($ => $.settings.network.incompleteCustomProxy))}
                  </p>
                  {settings.proxyMode === 'system' && systemProxyStatus !== 'idle' && (
                    <p className="settings-group-footer settings-network-note" role="status">
                      {systemProxyStatus === 'checking' && <RefreshCw size={14} className="animate-spin text-accent shrink-0" aria-hidden="true" />}
                      {systemProxyStatus === 'detected' && <Check size={14} className="text-green-500 shrink-0" aria-hidden="true" />}
                      {systemProxyStatus === 'none' && <Info size={14} className="text-accent shrink-0" aria-hidden="true" />}
                      {systemProxyStatus === 'error' && <AlertCircle size={14} className="text-yellow-500 shrink-0" aria-hidden="true" />}
                      <span>
                        {systemProxyStatus === 'checking' && t($ => $.settings.network.checkingSystemProxy)}
                        {systemProxyStatus === 'detected' && t($ => $.settings.network.detectedSystemProxy)}
                        {systemProxyStatus === 'none' && t($ => $.settings.network.noSystemProxy)}
                        {systemProxyStatus === 'error' && t($ => $.settings.network.systemProxyReadFailed)}
                      </span>
                    </p>
                  )}
                </div>

                <h2 className="settings-section-title settings-network-section-title">{t($ => $.settings.network.identity)}</h2>
                <div id="network-settings-group-general-identity" className="mac-settings-group settings-popup-group">
                  <div className="mac-settings-row settings-network-row">
                    <div className="settings-row-label">
                      <span>{t($ => $.settings.network.customUserAgent)}</span>
                      <small>{t($ => $.settings.network.userAgentDescription)}</small>
                    </div>
                    <div
                      className="settings-combobox"
                      ref={userAgentMenuRef}
                      onBlur={(event) => {
                        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                          setIsUserAgentMenuOpen(false);
                        }
                      }}
                    >
                      <input
                        type="text"
                        value={settings.customUserAgent}
                        onChange={(e) => settings.setCustomUserAgent(e.target.value)}
                        onFocus={() => setIsUserAgentMenuOpen(true)}
                        placeholder={t($ => $.settings.network.userAgentPlaceholder)}
                        className="app-control settings-network-input font-mono"
                        role="combobox"
                        aria-expanded={isUserAgentMenuOpen}
                        aria-controls="user-agent-suggestions"
                      />
                      {isUserAgentMenuOpen && (
                        <div id="user-agent-suggestions" className="settings-combobox-menu" role="listbox">
                          {USER_AGENT_SUGGESTIONS.map(option => (
                            <button
                              key={option.label}
                              type="button"
                              className="settings-combobox-option"
                              role="option"
                              aria-selected={settings.customUserAgent === option.value}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => {
                                settings.setCustomUserAgent(option.value);
                                setIsUserAgentMenuOpen(false);
                              }}
                            >
                              <span className="settings-combobox-value">{option.value}</span>
                              <span className="settings-combobox-meta">{
                                (option.label === 'Chrome (Windows)' ? t($ => $.settings.network.chromeWindows)
                                  : option.label === 'Chrome (macOS)' ? t($ => $.settings.network.chromeMacos)
                                    : option.label === 'Edge (Windows)' ? t($ => $.settings.network.edgeWindows)
                                      : option.label === 'Firefox (Windows)' ? t($ => $.settings.network.firefoxWindows)
                                        : option.label === 'Firefox (macOS)' ? t($ => $.settings.network.firefoxMacos)
                                          : t($ => $.settings.network.safariMacos))
                                } · {
                                  option.detail === 'Windows desktop'
                                    ? t($ => $.settings.network.windowsDesktop)
                                    : t($ => $.settings.network.macosDesktop)
                                }</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                  <p className="settings-group-footer">{t($ => $.settings.network.userAgentOverrides)}</p>
                </div>
              </div>

              <div id="network-settings-panel-discovery" className="settings-network-panel" role="tabpanel" aria-labelledby="network-settings-tab-discovery" hidden={networkSection !== 'discovery'} tabIndex={0}>
              <h2 className="settings-section-title settings-network-section-title">{t($ => $.settings.network.torrentPeerDiscovery)}</h2>
              <div className="mac-settings-group">
                <label className="mac-settings-row settings-network-row cursor-default">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.network.torrentDht)}</span>
                    <small>{t($ => $.settings.network.torrentDhtDescription)}</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.torrentEnableDht}
                    onChange={(event) => settings.setTorrentEnableDht(event.target.checked)}
                    className="mac-switch"
                  />
                </label>
                <label className="mac-settings-row settings-network-row cursor-default">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.network.torrentDht6)}</span>
                    <small>{t($ => $.settings.network.torrentDht6Description)}</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.torrentEnableDht6}
                    onChange={(event) => settings.setTorrentEnableDht6(event.target.checked)}
                    disabled={!settings.torrentIpv6Enabled}
                    className="mac-switch disabled:opacity-50"
                  />
                </label>
                <label className="mac-settings-row settings-network-row cursor-default">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.network.torrentIpv6Enabled)}</span>
                    <small>{t($ => $.settings.network.torrentIpv6EnabledDescription)}</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.torrentIpv6Enabled}
                    onChange={(event) => settings.setTorrentIpv6Enabled(event.target.checked)}
                    className="mac-switch"
                  />
                </label>
                <label className="mac-settings-row settings-network-row cursor-default">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.network.torrentPex)}</span>
                    <small>{t($ => $.settings.network.torrentPexDescription)}</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.torrentEnablePex}
                    onChange={(event) => settings.setTorrentEnablePex(event.target.checked)}
                    className="mac-switch"
                  />
                </label>
                <label className="mac-settings-row settings-network-row cursor-default">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.network.torrentLpd)}</span>
                    <small>{t($ => $.settings.network.torrentLpdDescription)}</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.torrentEnableLpd}
                    onChange={(event) => settings.setTorrentEnableLpd(event.target.checked)}
                    className="mac-switch"
                  />
                </label>
                <p className="settings-group-footer settings-network-note">
                  <Info size={14} aria-hidden="true" />
                  <span>{t($ => $.settings.network.torrentPeerDiscoveryRestartNote)}</span>
                </p>
              </div>
              </div>

              <div id="network-settings-panel-connection" className="settings-network-panel" role="tabpanel" aria-labelledby="network-settings-tab-connection" hidden={networkSection !== 'connection'} tabIndex={0}>
              <h2 className="settings-section-title settings-network-section-title">{t($ => $.settings.network.torrentNetwork)}</h2>
              <div className="mac-settings-group">
                <TorrentNetworkTextInput
                  field="torrentListenPort"
                  value={settings.torrentListenPort}
                  label={t($ => $.settings.network.torrentListenPort)}
                  description={t($ => $.settings.network.torrentListenPortDescription)}
                  placeholder="6881-6999"
                  onCommit={settings.setTorrentListenPort}
                  onError={showTorrentNetworkInputError}
                  className="app-control settings-port-input text-center"
                />
                <TorrentNetworkTextInput
                  field="torrentBindAddress"
                  value={settings.torrentBindAddress}
                  label={t($ => $.settings.network.torrentBindAddress)}
                  description={t($ => $.settings.network.torrentBindAddressDescription)}
                  placeholder="192.0.2.10 or 2001:db8::10"
                  onCommit={settings.setTorrentBindAddress}
                  onError={showTorrentNetworkInputError}
                />
                <TorrentNetworkTextInput
                  field="torrentDhtListenPort"
                  value={settings.torrentDhtListenPort}
                  label={t($ => $.settings.network.torrentDhtListenPort)}
                  description={t($ => $.settings.network.torrentDhtListenPortDescription)}
                  placeholder="6881-6999"
                  onCommit={settings.setTorrentDhtListenPort}
                  onError={showTorrentNetworkInputError}
                  className="app-control settings-port-input text-center"
                />
                <TorrentNetworkTextInput
                  field="torrentExternalIp"
                  value={settings.torrentExternalIp}
                  label={t($ => $.settings.network.torrentExternalIp)}
                  description={t($ => $.settings.network.torrentExternalIpDescription)}
                  placeholder={t($ => $.settings.network.torrentExternalIpPlaceholder)}
                  onCommit={settings.setTorrentExternalIp}
                  onError={showTorrentNetworkInputError}
                />
                <TorrentNetworkTextInput
                  field="torrentDhtEntryPoint"
                  value={settings.torrentDhtEntryPoint}
                  label={t($ => $.settings.network.torrentDhtEntryPoint)}
                  description={t($ => $.settings.network.torrentDhtEntryPointDescription)}
                  placeholder="router.example:6881"
                  onCommit={settings.setTorrentDhtEntryPoint}
                  onError={showTorrentNetworkInputError}
                />
                <TorrentNetworkTextInput
                  field="torrentDhtEntryPoint6"
                  value={settings.torrentDhtEntryPoint6}
                  label={t($ => $.settings.network.torrentDhtEntryPoint6)}
                  description={t($ => $.settings.network.torrentDhtEntryPoint6Description)}
                  placeholder="[2001:db8::1]:6881"
                  onCommit={settings.setTorrentDhtEntryPoint6}
                  onError={showTorrentNetworkInputError}
                />
                <TorrentNetworkTextInput
                  field="torrentDhtListenAddr6"
                  value={settings.torrentDhtListenAddr6}
                  label={t($ => $.settings.network.torrentDhtListenAddr6)}
                  description={t($ => $.settings.network.torrentDhtListenAddr6Description)}
                  placeholder="2001:db8::2"
                  onCommit={settings.setTorrentDhtListenAddr6}
                  onError={showTorrentNetworkInputError}
                />
                <TorrentNetworkTextInput
                  field="torrentLpdInterface"
                  value={settings.torrentLpdInterface}
                  label={t($ => $.settings.network.torrentLpdInterface)}
                  description={t($ => $.settings.network.torrentLpdInterfaceDescription)}
                  placeholder="en0"
                  onCommit={settings.setTorrentLpdInterface}
                  onError={showTorrentNetworkInputError}
                />
                <TorrentNetworkTextInput
                  field="torrentPeerIdPrefix"
                  value={settings.torrentPeerIdPrefix}
                  label={t($ => $.settings.network.torrentPeerIdPrefix)}
                  description={t($ => $.settings.network.torrentPeerIdPrefixDescription)}
                  placeholder="-FL-1-4-2-"
                  maxLength={20}
                  onCommit={settings.setTorrentPeerIdPrefix}
                  onError={showTorrentNetworkInputError}
                />
                <TorrentNetworkTextInput
                  field="torrentPeerAgent"
                  value={settings.torrentPeerAgent}
                  label={t($ => $.settings.network.torrentPeerAgent)}
                  description={t($ => $.settings.network.torrentPeerAgentDescription)}
                  placeholder="Firelink/1.4.2"
                  maxLength={128}
                  onCommit={settings.setTorrentPeerAgent}
                  onError={showTorrentNetworkInputError}
                />
                <div className="mac-settings-row settings-network-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.network.torrentSeparateSeedSlots)}</span>
                    <small>{t($ => $.settings.network.torrentSeparateSeedSlotsDescription)}</small>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.torrentSeparateSeedSlots}
                    onChange={(event) => settings.setTorrentSeparateSeedSlots(event.target.checked)}
                    className="mac-switch"
                    aria-label={t($ => $.settings.network.torrentSeparateSeedSlots)}
                  />
                </div>
                <div className="mac-settings-row settings-network-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.network.torrentMaxConcurrentSeeds)}</span>
                    <small>{t($ => $.settings.network.torrentMaxConcurrentSeedsDescription)}</small>
                  </div>
                  <input
                    type="number"
                    min={MIN_TORRENT_MAX_CONCURRENT_SEEDS}
                    max={MAX_TORRENT_MAX_CONCURRENT_SEEDS}
                    step={1}
                    disabled={!settings.torrentSeparateSeedSlots}
                    value={torrentMaxConcurrentSeedsInput}
                    onChange={(event) => setTorrentMaxConcurrentSeedsInput(event.target.value)}
                    onBlur={(event) => commitTorrentMaxConcurrentSeeds(event.target.value)}
                    className="app-control settings-port-input text-center"
                    aria-label={t($ => $.settings.network.torrentMaxConcurrentSeeds)}
                  />
                </div>
                <p className="settings-group-footer settings-network-note">
                  <Info size={14} aria-hidden="true" />
                  <span>{t($ => $.settings.network.torrentNetworkRestartNote)}</span>
                </p>
              </div>
              </div>

              <div id="network-settings-panel-limits" className="settings-network-panel" role="tabpanel" aria-labelledby="network-settings-tab-limits" hidden={networkSection !== 'limits'} tabIndex={0}>
              <h2 className="settings-section-title settings-network-section-title">{t($ => $.settings.network.torrentResourceLimits)}</h2>
              <div className="mac-settings-group">
                <div className="mac-settings-row settings-network-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.network.torrentMaxOpenFiles)}</span>
                    <small>{t($ => $.settings.network.torrentMaxOpenFilesDescription)}</small>
                  </div>
                  <input
                    type="number"
                    min={MIN_TORRENT_MAX_OPEN_FILES}
                    max={MAX_TORRENT_MAX_OPEN_FILES}
                    step={1}
                    value={torrentMaxOpenFilesInput}
                    onChange={(event) => setTorrentMaxOpenFilesInput(event.target.value)}
                    onBlur={(event) => commitTorrentMaxOpenFiles(event.target.value)}
                    className="app-control settings-port-input text-center"
                    aria-label={t($ => $.settings.network.torrentMaxOpenFiles)}
                  />
                </div>
                <TorrentNetworkTextInput
                  field="aria2DiskCache"
                  value={settings.aria2DiskCache}
                  label={t($ => $.settings.network.aria2DiskCache)}
                  description={t($ => $.settings.network.aria2DiskCacheDescription)}
                  placeholder="16M"
                  onCommit={settings.setAria2DiskCache}
                  onError={showTorrentNetworkInputError}
                  className="app-control settings-network-input text-center"
                />
                <div className="mac-settings-row settings-network-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.network.torrentOverallUploadLimit)}</span>
                    <small>{t($ => $.settings.network.torrentOverallUploadLimitDescription)}</small>
                  </div>
                  <input
                    type="text"
                    value={torrentOverallUploadLimitInput}
                    onChange={(event) => setTorrentOverallUploadLimitInput(event.target.value)}
                    onBlur={(event) => commitTorrentOverallUploadLimit(event.target.value)}
                    placeholder="1M"
                    className="app-control settings-network-input text-center"
                    aria-label={t($ => $.settings.network.torrentOverallUploadLimit)}
                  />
                </div>
              </div>
              </div>

              <div id="network-settings-panel-advanced" className="settings-network-panel" role="tabpanel" aria-labelledby="network-settings-tab-advanced" hidden={networkSection !== 'advanced'} tabIndex={0}>
              <h2 className="settings-section-title settings-network-section-title">{t($ => $.settings.network.torrentAdvanced)}</h2>
              <div className="mac-settings-group">
                <div className="mac-settings-row settings-network-row">
                  <div className="settings-row-label">
                    <span>{t($ => $.settings.network.torrentDhtMessageTimeout)}</span>
                    <small>{t($ => $.settings.network.torrentDhtMessageTimeoutDescription)}</small>
                  </div>
                  <input
                    type="number"
                    min={MIN_TORRENT_DHT_MESSAGE_TIMEOUT}
                    max={MAX_TORRENT_DHT_MESSAGE_TIMEOUT}
                    step={1}
                    value={torrentDhtMessageTimeoutInput}
                    onChange={(event) => setTorrentDhtMessageTimeoutInput(event.target.value)}
                    onBlur={(event) => commitTorrentDhtMessageTimeout(event.target.value)}
                    className="app-control settings-port-input text-center"
                    aria-label={t($ => $.settings.network.torrentDhtMessageTimeout)}
                  />
                </div>
                <p className="settings-group-footer settings-network-note">
                  <Info size={14} aria-hidden="true" />
                  <span>{t($ => $.settings.network.torrentNetworkRestartNote)}</span>
                </p>
              </div>
              </div>
            </div>
          )}

          {/* Locations Pane */}
          {activeTab === 'locations' && (
            <div className="settings-pane max-w-[760px]">
              <div className="mac-settings-group">
                <div className="mac-settings-row">
                  <div>
                    <span className="text-[13px] font-semibold text-text-primary">{t($ => $.settings.locations.baseDownloadFolder)}</span>
                    <p className="mt-0.5 text-[11px] text-text-muted">{t($ => $.settings.locations.baseDownloadFolderDescription)}</p>
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={settings.baseDownloadFolder}
                      onChange={(e) => settings.setBaseDownloadFolder(e.target.value)}
                      onBlur={() => {
                        settings.setBaseDownloadFolder(settings.baseDownloadFolder.trim() || '~/Downloads');
                      }}
                      className="app-control w-64 text-[11px] px-2"
                      placeholder="~/Downloads"
                    />
                    <button
                      onClick={handleBrowseBase}
                      className="app-button px-3 text-xs text-text-secondary hover:bg-item-hover"
                    >
                      {t($ => $.settings.locations.browse)}
                    </button>
                  </div>
                </div>
              </div>

              <div className="mac-settings-group">
                <label className="mac-settings-row cursor-default">
                  <span className="text-[13px] text-text-primary">{t($ => $.settings.locations.askWhereToSave)}</span>
                  <input
                    type="checkbox"
                    checked={settings.askWhereToSaveEachFile}
                    onChange={(e) => settings.setAskWhereToSaveEachFile(e.target.checked)}
                    className="mac-switch"
                  />
                </label>
              </div>

              <div className="mac-settings-group">
                <label className="mac-settings-row cursor-default">
                  <div>
                    <span className="text-[13px] text-text-primary">{t($ => $.settings.locations.rememberLastUsedDownloadDirectory)}</span>
                    <p className="mt-0.5 text-[11px] text-text-muted">{t($ => $.settings.locations.rememberLastUsedDownloadDirectoryDescription)}</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.rememberLastUsedDownloadDirectory}
                    onChange={(e) => settings.setRememberLastUsedDownloadDirectory(e.target.checked)}
                    className="mac-switch"
                  />
                </label>
              </div>

              <div className="mac-settings-group">
                <label className="mac-settings-row cursor-default">
                  <div>
                    <span className="text-[13px] text-text-primary">{t($ => $.settings.locations.automaticCategorySubfolders)}</span>
                    <p className="mt-0.5 text-[11px] text-text-muted">{t($ => $.settings.locations.automaticCategorySubfoldersDescription)}</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.categorySubfoldersEnabled}
                    onChange={(e) => settings.setCategorySubfoldersEnabled(e.target.checked)}
                    className="mac-switch"
                  />
                </label>
              </div>

              <div className="mac-settings-group">
                <div className="mac-settings-row bg-item-hover/20">
                  <span className="text-[13px] font-semibold text-text-primary">{t($ => $.settings.locations.categorySubfolders)}</span>
                  <span className="text-[11px] text-text-muted">
                    {settings.categorySubfoldersEnabled ? t($ => $.settings.locations.relativeToBase) : t($ => $.settings.locations.disabled)}
                  </span>
                </div>


                <div
                  className={`flex flex-col divide-y divide-border-color/30 ${
                    settings.categorySubfoldersEnabled ? '' : 'opacity-50'
                  }`}
                  aria-disabled={!settings.categorySubfoldersEnabled}
                >
                  {DOWNLOAD_CATEGORIES.map((category) => (
                    <div
                      key={category}
                      className={`flex flex-col gap-2 px-4 py-3 transition-colors ${
                        settings.categorySubfoldersEnabled ? 'hover:bg-item-hover/20' : ''
                      }`}
                    >
                      <div className="flex justify-between items-center">
                        <span className="text-[13px] font-medium text-text-primary w-32 shrink-0">{categoryLabel(category)}</span>
                        <CategoryFolderInput
                          category={category}
                          categoryLabel={categoryLabel(category)}
                          settings={settings}
                          onBrowse={() => handleBrowseCategory(category)}
                          disabled={!settings.categorySubfoldersEnabled}
                        />
                      </div>
                    </div>
                  ))}
                </div>
                
                <div className="mac-settings-row justify-end border-t-0">
                  <button
                    onClick={() => {
                      settings.resetCategoryLocations();
                      showToast(t($ => $.settings.locations.resetToast), 'success');
                    }}
                    disabled={!settings.categorySubfoldersEnabled}
                    className="app-control hover:bg-item-hover text-text-secondary px-4 py-1 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                  >
                    {t($ => $.settings.locations.resetDefaults)}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Site Logins Pane */}
          {activeTab === 'sitelogins' && (
            <div className="settings-pane max-w-[760px]">
              <h2 className="settings-section-title">{t($ => $.settings.siteLogins.title)}</h2>

              {/* Site Logins List */}
              <div className="mac-settings-group">
                {(settings.siteLogins || []).length === 0 ? (
                  <p className="text-center text-text-muted text-[13px] py-6 px-4">{t($ => $.settings.siteLogins.noSavedLogins)}</p>
                ) : (
                  <div className="max-h-[240px] overflow-y-auto divide-y divide-border-color">
                    {(settings.siteLogins || []).map((login) => (
                      <div key={login.id} className="mac-settings-row border-b-0">
                        <div className="settings-row-label min-w-0">
                          <span className="font-mono text-[12px] font-semibold truncate">{login.urlPattern}</span>
                          <small>{t($ => $.settings.siteLogins.user, { username: login.username })}</small>
                        </div>
                        <button
                          type="button"
                          onClick={async () => {
                            if (!settings.keychainAccessReady) {
                              settings.setShowKeychainModal(true);
                              return;
                            }
                            try {
                              await runSettingsPersistenceTransaction(async () => {
                                await invoke('delete_site_login', { id: login.id });
                                settings.removeSiteLogin(login.id);
                              });
                              showToast(t($ => $.settings.siteLogins.deletedCredential), 'success');
                            } catch (error) {
                              if (String(error).includes('Credential-store access')) {
                                settings.setKeychainAccessReady(false);
                                settings.setShowKeychainModal(true);
                              }
                              showToast(t($ => $.settings.siteLogins.deleteFailed, { detail: String(error) }), 'error');
                            }
                          }}
                          className="app-icon-button shrink-0 text-text-muted hover:text-red-500"
                          title={t($ => $.settings.siteLogins.deleteCredential)}
                          aria-label={t($ => $.settings.siteLogins.deleteCredential)}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Add Site Login Form */}
              <h2 className="settings-section-title">{t($ => $.settings.siteLogins.addTitle)}</h2>
              <form
                className="mac-settings-group"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleAddLogin();
                }}
              >
                {loginError && (
                  <div className="px-4 py-2.5 border-b border-border-color bg-red-500/10 text-red-600 dark:text-red-400 text-xs" role="alert">
                    {loginError}
                  </div>
                )}

                <div className="mac-settings-row">
                  <div className="settings-row-label w-36 shrink-0">
                    <label htmlFor="site-login-pattern">{t($ => $.settings.siteLogins.urlPattern)}</label>
                  </div>
                  <div className="flex-1 min-w-0">
                    <input
                      id="site-login-pattern"
                      type="text"
                      dir="ltr"
                      value={loginPattern}
                      onChange={(e) => {
                        setLoginPattern(e.target.value);
                        setLoginFieldErrors(current => ({ ...current, pattern: undefined }));
                      }}
                      placeholder={t($ => $.settings.siteLogins.urlPatternPlaceholder)}
                      aria-invalid={Boolean(loginFieldErrors.pattern)}
                      className="app-control px-3 py-1.5 w-full"
                    />
                    {loginFieldErrors.pattern && <p className="text-red-600 dark:text-red-400 text-xs mt-1">{loginFieldErrors.pattern}</p>}
                  </div>
                </div>

                <div className="mac-settings-row">
                  <div className="settings-row-label w-36 shrink-0">
                    <label htmlFor="site-login-username">{t($ => $.settings.siteLogins.username)}</label>
                  </div>
                  <div className="flex-1 min-w-0">
                    <input
                      id="site-login-username"
                      type="text"
                      value={loginUser}
                      onChange={(e) => {
                        setLoginUser(e.target.value);
                        setLoginFieldErrors(current => ({ ...current, username: undefined }));
                      }}
                      placeholder={t($ => $.settings.siteLogins.usernamePlaceholder)}
                      aria-invalid={Boolean(loginFieldErrors.username)}
                      className="app-control px-3 py-1.5 w-full"
                    />
                    {loginFieldErrors.username && <p className="text-red-600 dark:text-red-400 text-xs mt-1">{loginFieldErrors.username}</p>}
                  </div>
                </div>

                <div className="mac-settings-row">
                  <div className="settings-row-label w-36 shrink-0">
                    <label htmlFor="site-login-password">{t($ => $.settings.siteLogins.password)}</label>
                  </div>
                  <div className="flex-1 min-w-0">
                    <input
                      id="site-login-password"
                      type="password"
                      value={loginPass}
                      onChange={(e) => {
                        setLoginPass(e.target.value);
                        setLoginFieldErrors(current => ({ ...current, password: undefined }));
                      }}
                      placeholder={t($ => $.settings.siteLogins.passwordPlaceholder)}
                      aria-invalid={Boolean(loginFieldErrors.password)}
                      className="app-control px-3 py-1.5 w-full"
                    />
                    {loginFieldErrors.password && <p className="text-red-600 dark:text-red-400 text-xs mt-1">{loginFieldErrors.password}</p>}
                  </div>
                </div>

                <div className="mac-settings-row justify-end bg-bg-modal-accent/60">
                  <button
                    type="submit"
                    disabled={isSavingLogin}
                    className="app-button app-button-primary px-4 py-1.5 text-xs whitespace-nowrap disabled:opacity-50"
                  >
                    <Plus size={14} aria-hidden="true" /> {isSavingLogin ? t($ => $.settings.siteLogins.saving) : t($ => $.settings.siteLogins.addLogin)}
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* Power Pane */}
          {activeTab === 'power' && <PowerSettingsTab />}

          {/* Engine Pane */}
          {activeTab === 'engine' && (
<div className="settings-pane space-y-5 max-w-[760px]">
<div className="flex flex-wrap items-center justify-between gap-3 px-1">
<div className="min-w-0">
<h2 className="text-[13px] font-semibold text-text-primary">{t($ => $.settings.engine.title)}</h2>
<p className="text-[12px] text-text-muted mt-0.5">{t($ => $.settings.engine.description)}</p>
</div>
<button
type="button"
onClick={() => {
  runEngineChecks(true);
  setUsenetRefreshToken(current => current + 1);
}}
disabled={isRecheckingEngines}
className="app-button px-3 py-1.5 text-[12px] whitespace-nowrap shrink-0 disabled:opacity-60"
>
<RefreshCw size={13} className={isRecheckingEngines ? 'animate-spin' : ''} aria-hidden="true" />
{isRecheckingEngines ? t($ => $.settings.common.checking) : t($ => $.settings.engine.recheck)}
</button>
</div>

{(() => {
                const a2 = findEngine('aria2'); const yt = findEngine('ytdlp');
                const ff = findEngine('ffmpeg'); const qjs = findEngine('quickjs');
                return (
                  <div className="space-y-4">
                    {/* aria2 card */}
                    <div className="mac-settings-group !mb-0 p-4 space-y-2.5">
                      <h4 className="text-[13px] font-semibold text-text-primary flex items-center gap-2 border-b border-border-color pb-2">
                        <Terminal size={14} className="text-accent-text" aria-hidden="true" /> {t($ => $.settings.engine.coreDownloader)}
                      </h4>
                      <div className="grid grid-cols-[100px_1fr] text-[13px] items-center gap-x-2">
                        <span className="text-text-secondary">{t($ => $.settings.engine.version)}</span>
                        <span className="font-mono text-xs text-text-muted select-all truncate">{renderEngineVersion(a2)}</span>
                      </div>
                      <div className="grid grid-cols-[100px_1fr] text-[13px] items-center gap-x-2">
                        <span className="text-text-secondary">{t($ => $.settings.engine.status)}</span>
                        {renderEngineStatus(a2)}
                      </div>
                      {renderEngineDetails(a2)}
                    </div>

                    {/* yt-dlp / ffmpeg / quickjs card */}
                    <div className="mac-settings-group !mb-0 p-4 space-y-2.5">
                      <h4 className="text-[13px] font-semibold text-text-primary flex items-center gap-2 border-b border-border-color pb-2">
                        <Terminal size={14} className="text-orange-500" aria-hidden="true" /> {t($ => $.settings.engine.mediaExtractors)}
                      </h4>
                      {[
                        { key: 'ytdlp', item: yt, label: 'yt-dlp' },
                        { key: 'ffmpeg', item: ff, label: 'FFmpeg' },
                        { key: 'quickjs', item: qjs, label: 'QuickJS' },
                      ].map(({ key, item, label }) => (
                        <div key={key}>
                          <div className="grid grid-cols-[100px_1fr_80px] text-[13px] items-center gap-x-2">
                            <span className="text-text-secondary font-medium">{label}</span>
                            <span className="font-mono text-xs text-text-muted select-all truncate">{renderEngineVersion(item)}</span>
                            <span className="text-end">{renderEngineStatus(item)}</span>
                          </div>
                          {renderEngineDetails(item)}
                        </div>
                      ))}

                      <div className="grid grid-cols-1 items-start gap-2 text-[13px] border-t border-border-color pt-3 mt-2 sm:grid-cols-[180px_minmax(0,1fr)] sm:items-center sm:gap-4">
                        <label htmlFor="media-browser-cookie-source" className="text-text-secondary font-medium">{t($ => $.settings.engine.browserCookiesSource)}</label>
                        <select
                          id="media-browser-cookie-source"
                          value={mediaCookieSourceOptions.some(option => option.value === settings.mediaCookieSource) ? settings.mediaCookieSource : 'none'}
                          onChange={(e) => settings.setMediaCookieSource(e.target.value)}
                          className="app-control w-full"
                        >
                          {mediaCookieSourceOptions.map(option => (
                            <option key={option.value} value={option.value} disabled={option.disabled}>
                              {option.value === 'none'
                                ? t($ => $.settings.engine.none)
                                : option.label === 'safariUnsupported'
                                  ? t($ => $.settings.network.safariUnsupported)
                                  : option.label === 'safariMacos'
                                  ? t($ => $.settings.network.safariMacos)
                                  : option.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      <p className="text-text-muted text-xs mt-1">{t($ => $.settings.engine.cookieDescription)}</p>
                      {settings.mediaCookieSource !== 'none' && mediaCookieSourceSupported && (
                        <div className="mt-2 space-y-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              className="app-button px-2.5 py-1.5 text-xs"
                              onClick={() => void handleCheckBrowserCookieAccess()}
                              disabled={browserCookieAccessStatus.state === 'checking'}
                            >
                              {browserCookieAccessStatus.state === 'checking'
                                ? t($ => $.settings.engine.checkingBrowserCookieAccess)
                                : t($ => $.settings.engine.checkBrowserCookieAccess)}
                            </button>
                            {platform.os === 'macos' && (
                              <button
                                type="button"
                                className="app-button px-2.5 py-1.5 text-xs"
                                onClick={() => void handleOpenBrowserCookieAccessSettings()}
                              >
                                {t($ => $.settings.engine.openMacosPrivacySettings)}
                              </button>
                            )}
                          </div>
                          {browserCookieAccessStatus.state === 'accessible' && (
                            <p className="text-xs text-green-500">
                              {t($ => $.settings.engine.browserCookieAccessGranted)}
                            </p>
                          )}
                          {browserCookieAccessStatus.state === 'permissionDenied' && (
                            <p className="text-xs text-red-400">
                              {platform.os === 'macos'
                                ? t($ => $.settings.engine.browserCookieAccessDeniedMacos)
                                : t($ => $.settings.engine.browserCookieAccessDenied)}
                            </p>
                          )}
                          {browserCookieAccessStatus.state === 'locked' && (
                            <p className="text-xs text-amber-400">
                              {t($ => $.settings.engine.browserCookieAccessLocked)}
                            </p>
                          )}
                          {browserCookieAccessStatus.state === 'notFound' && (
                            <p className="text-xs text-amber-400">
                              {t($ => $.settings.engine.browserCookieAccessNotFound)}
                            </p>
                          )}
                          {browserCookieAccessStatus.state === 'error' && (
                            <p className="text-xs text-red-400">{browserCookieAccessStatus.message}</p>
                          )}
                        </div>
                      )}
                      <div className="border-t border-border-modal/50 pt-3 mt-2 space-y-2 text-[13px]">
                        <div className="min-w-0">
                          <label className="text-text-secondary font-semibold">
                            {settings.mediaCookieSource === 'safari'
                              ? t($ => $.settings.engine.safariCookieDatabaseLabel)
                              : t($ => $.settings.engine.browserProfileFolder)}
                          </label>
                          <p className="text-text-muted text-xs mt-1">
                            {settings.mediaCookieSource === 'safari'
                              ? t($ => $.settings.engine.safariCookieDatabaseDescription)
                              : t($ => $.settings.engine.browserProfileFolderDescription)}
                          </p>
                        </div>
                        <div className="grid min-w-0 grid-cols-1 items-center gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                          <span
                            className="min-w-0 font-mono text-xs text-text-muted truncate"
                            title={settings.mediaCookieBrowserProfiles[settings.mediaCookieSource] || undefined}
                          >
                            {settings.mediaCookieSource === 'none'
                              ? t($ => $.settings.engine.none)
                              : settings.mediaCookieBrowserProfiles[settings.mediaCookieSource] || t($ => $.settings.engine.none)}
                          </span>
                          <div className="flex flex-wrap gap-2 sm:justify-end">
                            <button
                              type="button"
                              className="app-button px-2.5 py-1.5 text-xs"
                              onClick={() => void handleBrowseMediaCookieBrowserProfile()}
                              disabled={settings.mediaCookieSource === 'none' || !mediaCookieSourceSupported}
                            >
                              {settings.mediaCookieSource === 'safari'
                                ? t($ => $.settings.engine.chooseSafariCookieDatabase)
                                : t($ => $.settings.engine.chooseBrowserProfileFolder)}
                            </button>
                            {settings.mediaCookieSource !== 'none' && settings.mediaCookieBrowserProfiles[settings.mediaCookieSource] && (
                              <button
                                type="button"
                                className="app-button px-2.5 py-1.5 text-xs"
                                onClick={() => settings.setMediaCookieBrowserProfile(settings.mediaCookieSource, '')}
                              >
                                {t($ => $.settings.engine.clearBrowserProfilePath)}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="border-t border-border-modal/50 pt-3 mt-2 space-y-2 text-[13px]">
                        <div className="min-w-0">
                          <label className="text-text-secondary font-semibold">{t($ => $.settings.engine.cookieFile)}</label>
                          <p className="text-text-muted text-xs mt-1">{t($ => $.settings.engine.cookieFileDescription)}</p>
                        </div>
                        <div className="grid min-w-0 grid-cols-1 items-center gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                          <span className="min-w-0 font-mono text-xs text-text-muted truncate" title={settings.mediaCookieFile || undefined}>
                            {settings.mediaCookieFile || t($ => $.settings.engine.none)}
                          </span>
                          <div className="flex flex-wrap gap-2 sm:justify-end">
                            <button
                              type="button"
                              className="app-button px-2.5 py-1.5 text-xs"
                              onClick={() => void handleBrowseMediaCookieFile()}
                            >
                              {t($ => $.settings.engine.chooseCookieFile)}
                            </button>
                            {settings.mediaCookieFile && (
                              <button
                                type="button"
                                className="app-button px-2.5 py-1.5 text-xs"
                                onClick={() => settings.setMediaCookieFile('')}
                              >
                                {t($ => $.settings.engine.clearCookieFile)}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Optional Usenet (NZBGet) engine card */}
                    <UsenetSettings refreshToken={usenetRefreshToken} />
                  </div>
                );
              })()}
            </div>
          )}

          {/* Integrations Pane */}
          {activeTab === 'integrations' && (
            <div className="settings-pane space-y-5 max-w-[760px]">
              <div className="flex items-center gap-3 px-1">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-orange-500/14 text-orange-500">
                  <Puzzle size={20} aria-hidden="true" />
                </span>
                <div>
                  <h2 className="text-[14px] font-semibold text-text-primary">{t($ => $.settings.integrations.title)}</h2>
                  <p className="text-text-muted text-xs mt-0.5">{t($ => $.settings.integrations.description)}</p>
                </div>
              </div>

              {settings.isPairingTokenPersistent ? (
                <div className="bg-green-500/10 border border-green-500/20 rounded-[10px] p-3.5 flex items-center gap-3">
                  <div className="p-1.5 bg-green-500/20 rounded-full text-green-500 flex-shrink-0">
                    <Check size={16} strokeWidth={2.5} aria-hidden="true" />
                  </div>
                  <div className="flex-1">
                    <h4 className="text-sm font-semibold text-green-500 m-0">
                      {platform.portable ? t($ => $.settings.integrations.portablePairingEnabled) : t($ => $.settings.integrations.pairingTokenPersisted)}
                    </h4>
                    <p className="text-xs text-text-secondary m-0 mt-0.5">
                      {platform.portable
                        ? t($ => $.settings.integrations.portablePersistedDescription)
                        : t($ => $.settings.integrations.systemPersistedDescription)}
                    </p>
                  </div>
                </div>
              ) : (
                <div className="bg-orange-500/10 border border-orange-500/20 rounded-[10px] p-4 flex items-start gap-3">
                  <ShieldAlert className="w-5 h-5 text-orange-500 flex-shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="flex-1">
                    <h4 className="text-sm font-semibold text-text-primary mb-1">
                      {platform.portable ? t($ => $.settings.integrations.portablePairingAvailable) : t($ => $.settings.integrations.credentialStorageNeeded)}
                    </h4>
                    <p className="text-xs text-text-secondary mb-3">
                      {platform.portable
                        ? t($ => $.settings.integrations.portableAvailableDescription)
                        : t($ => $.settings.integrations.credentialStorageDescription)}
                    </p>
                    <button
                      type="button"
                      onClick={() => settings.setShowKeychainModal(true)}
                      className="app-button app-button-primary px-3.5 py-1.5 text-xs"
                    >
                    {platform.portable ? t($ => $.settings.integrations.reviewPortablePairing) : t($ => $.settings.integrations.grantCredentialAccess)}
                    </button>
                  </div>
                </div>
              )}

              {/* Step Guide Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">

                {/* Step 1 */}
                <div className="mac-settings-group !mb-0 p-4 flex flex-col justify-between gap-4 min-h-[190px]">
                  <div>
                    <div className="flex justify-between items-center mb-2.5">
                      <span className="bg-accent/18 text-accent-text font-bold rounded-full w-5 h-5 flex items-center justify-center text-xs">1</span>
                      <Copy size={15} className="text-accent-text" aria-hidden="true" />
                    </div>
                    <h4 className="text-[13px] font-semibold text-text-primary mb-1">{t($ => $.settings.integrations.copyToken)}</h4>
                    <p className="text-text-muted text-[11.5px] leading-relaxed">{t($ => $.settings.integrations.tokenDescription)}</p>
                  </div>
                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={() => void copyToken()}
                      className="app-button app-button-primary w-full px-2.5 py-1 text-[11.5px]"
                    >
                      <Copy size={12} aria-hidden="true" /> {t($ => $.settings.integrations.copyToken)}
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await settings.regeneratePairingToken();
                          showToast(t($ => $.settings.integrations.pairingTokenRegenerated), 'success');
                        } catch (error) {
                          showToast(t($ => $.settings.integrations.regenerateFailed, { detail: String(error) }), 'error');
                        }
                      }}
                      className="app-button w-full px-2.5 py-1 text-[11.5px]"
                    >
                      <RefreshCw size={12} aria-hidden="true" /> {t($ => $.settings.integrations.regenerateToken)}
                    </button>
                  </div>
                </div>

                {/* Step 2 */}
                <div className="mac-settings-group !mb-0 p-4 flex flex-col justify-between gap-4 min-h-[190px]">
                  <div>
                    <div className="flex justify-between items-center mb-2.5">
                      <span className="bg-orange-500/18 text-orange-500 font-bold rounded-full w-5 h-5 flex items-center justify-center text-xs">2</span>
                      <Globe size={15} className="text-orange-500" aria-hidden="true" />
                    </div>
                    <h4 className="text-[13px] font-semibold text-text-primary mb-1">{t($ => $.settings.integrations.getExtension)}</h4>
                    <p className="text-text-muted text-[11.5px] leading-relaxed">{t($ => $.settings.integrations.extensionDescription)}</p>
                  </div>
                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={() => void openExternalUrl(FIRELINK_FIREFOX_ADDON_URL, t($ => $.settings.integrations.firefoxAddons))}
                      className="app-button w-full px-2.5 py-1 text-[11.5px]"
                    >
                      {t($ => $.settings.integrations.firefoxAddons)}
                      <ExternalLink size={11} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void openExternalUrl(FIRELINK_EXTENSION_RELEASES_URL, t($ => $.settings.integrations.chromiumZip))}
                      className="app-button w-full px-2.5 py-1 text-[11.5px]"
                    >
                      {t($ => $.settings.integrations.chromiumZip)}
                      <ExternalLink size={11} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {/* Step 3 */}
                <div className="mac-settings-group !mb-0 p-4 flex flex-col min-h-[190px]">
                  <div className="flex justify-between items-center mb-2.5">
                    <span className="bg-green-500/18 text-green-500 font-bold rounded-full w-5 h-5 flex items-center justify-center text-xs">3</span>
                    <Puzzle size={15} className="text-green-500" aria-hidden="true" />
                  </div>
                  <h4 className="text-[13px] font-semibold text-text-primary mb-1">{t($ => $.settings.integrations.pasteConnect)}</h4>
                  <p className="text-text-muted text-[11.5px] leading-relaxed">{t($ => $.settings.integrations.pasteConnectDescription)}</p>
                </div>
              </div>

              {/* Status Info */}
              <div className="mac-settings-group !mb-0">
                <div className="mac-settings-row text-[12px]">
                  <span className="text-text-secondary font-medium">{t($ => $.settings.integrations.extensionServerStatus)}</span>
                  <span className={`${extensionServerPort ? 'text-green-500' : 'text-orange-400'} font-semibold flex items-center gap-1.5 tabular-nums`}>
                    {extensionServerPort
                      ? t($ => $.settings.integrations.listening, { port: extensionServerPort })
                      : t($ => $.settings.integrations.unavailable)}
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* About Pane */}
          {activeTab === 'about' && (
            <AboutSettingsTab
              appVersion={appVersion}
              manualUpdateStatus={manualUpdateStatus}
              isCheckingForUpdates={isCheckingForUpdates}
              onCheckForUpdates={handleCheckForUpdates}
              onReviewUpdate={reviewUpdate}
              openExternalUrl={openExternalUrl}
              onOpenDonate={onOpenDonate}
            />
          )}

            </div>
            </div>
            </div>
          </div>
        </div>

    </div>
  );
};
