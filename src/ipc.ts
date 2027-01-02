import type { DownloadRemovalJob } from "./bindings/DownloadRemovalJob";
import type { DownloadGroup } from './utils/downloadGroups';
import type { AppUpdateProgressEvent } from './bindings/AppUpdateProgressEvent';
import { invoke as tauriInvoke, type Channel } from '@tauri-apps/api/core';
import { error as logError } from './utils/logger';
import { listen as tauriListen, type EventCallback, type UnlistenFn } from '@tauri-apps/api/event';
import type { DownloadCategory } from './bindings/DownloadCategory';
import type { MacOsVisibilityMode } from './bindings/MacOsVisibilityMode';
import type { DownloadProgressEvent } from './bindings/DownloadProgressEvent';
import type { DownloadStateEvent } from './bindings/DownloadStateEvent';
import type { DownloadAllocationEvent } from './bindings/DownloadAllocationEvent';
import type { ExtensionDownload } from './bindings/ExtensionDownload';
import type { ExtensionMediaDiscoveryUpdate } from './bindings/ExtensionMediaDiscoveryUpdate';
import type { ExtensionCookieScope } from './bindings/ExtensionCookieScope';
import type { MediaMetadata } from './bindings/MediaMetadata';
import type { MediaPlaylistMetadata } from './bindings/MediaPlaylistMetadata';
import type { MediaCookieBrowserAccessStatus } from './bindings/MediaCookieBrowserAccessStatus';
import type { MetadataResponse } from './bindings/MetadataResponse';
import type { EngineStatusItem } from './bindings/EngineStatusItem';
import type { PostQueueAction } from './bindings/PostQueueAction';
import type { DownloadedUpdatePackage } from './bindings/DownloadedUpdatePackage';
import type { ReleaseCheckOutcome } from './bindings/ReleaseCheckOutcome';
import type { PairingTokenHydration } from './bindings/PairingTokenHydration';
import type { KeychainGrantStatus } from './bindings/KeychainGrantStatus';
import type { EnqueueItem } from './bindings/EnqueueItem';
import type { EnqueueAccepted } from './bindings/EnqueueAccepted';
import type { DownloadAssetRemovalPolicy } from './bindings/DownloadAssetRemovalPolicy';
import type { DownloadTargetInfo } from './bindings/DownloadTargetInfo';
import type { PlatformInfo } from './bindings/PlatformInfo';
import type { QueueConcurrencyConfig } from './bindings/QueueConcurrencyConfig';
import type { TorrentMetadata } from './bindings/TorrentMetadata';
import type { TorrentPeerDiagnostics } from './bindings/TorrentPeerDiagnostics';
import type { TorrentFileProgressSnapshot } from './bindings/TorrentFileProgressSnapshot';
import type { TorrentPieceProgressSnapshot } from './bindings/TorrentPieceProgressSnapshot';
import type { TorrentWebSeed } from './bindings/TorrentWebSeed';
import type { TorrentDetails } from './bindings/TorrentDetails';
import type { TorrentFileSelectionSnapshot } from './bindings/TorrentFileSelectionSnapshot';
import type { TorrentAvailabilitySnapshot } from './bindings/TorrentAvailabilitySnapshot';
import type { LoginStartStatus } from './bindings/LoginStartStatus';
import type { ChecksumVerificationResult } from './bindings/ChecksumVerificationResult';
import type { ExtensionDesktopStatus } from './bindings/ExtensionDesktopStatus';
import type { ProxyTestResult } from './bindings/ProxyTestResult';

export type { LoginStartStatus } from './bindings/LoginStartStatus';
export type { ChecksumVerificationResult } from './bindings/ChecksumVerificationResult';
export type { ExtensionDesktopStatus } from './bindings/ExtensionDesktopStatus';
export type { ProxyTestResult } from './bindings/ProxyTestResult';
export type { MediaCookieBrowserAccessStatus } from './bindings/MediaCookieBrowserAccessStatus';

export type DeepLinkHandoffPayload = {
  urls: string[];
  referer?: string | null;
  filename?: string | null;
  mediaMode?: 'auto' | 'media' | 'file' | null;
  headers?: string | null;
};

export type TrayActionName = 'pause-all' | 'resume-all' | 'add-from-clipboard' | 'toggle-speed-limit';
export type PendingTrayAction = { id: string; action: TrayActionName };
export type TrayActionResult = {
  action: TrayActionName;
  failedCount: number;
  operationFailed: boolean;
  persistenceFailed: boolean;
};
export type TrayActionExecution = Omit<TrayActionResult, 'action'>;
export type TrayActionClaim = {
  shouldExecute: boolean;
  execution: TrayActionExecution | null;
};

export type UsenetSettings = {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  connections: number;
};

export type UsenetSettingsResponse = UsenetSettings & {
  hasCredentials: boolean;
  hasPendingCredentialCleanup?: boolean;
  remoteServer: string;
  remoteUsername: string;
  remoteHasCredentials: boolean;
  remoteHasPendingCredentialCleanup?: boolean;
};

export type NzbgetEngine = {
  version: string;
  state: 'missing' | 'ready' | 'damaged';
  archiveBytes: number;
  installedBytes: number;
  portable: boolean;
  update: [string, number] | null;
};
export type NzbgetAction = 'status' | 'check' | 'install' | 'repair' | 'update' | 'offline'
  | 'remove' | 'forgetPassword' | 'resetProvider' | 'forgetRemotePassword' | 'resetRemoteServer';

type CommandMap = {
  manage_nzbget: { args: { action: NzbgetAction; archive?: string; expected?: string; proxy?: string | null }; result: NzbgetEngine };
  external_nzbget: { args: { server: string; username: string; password?: string; path?: string }; result: string };
  get_usenet_settings: { args: undefined; result: UsenetSettingsResponse };
  save_usenet_settings: { args: UsenetSettings & { password?: string }; result: void };
  save_remote_usenet_settings: { args: { server: string; username: string; password?: string }; result: void };
  import_nzb: { args: { path: string }; result: { id: string; url: string; fileName: string } };
  fetch_metadata: {
    args: { url: string; userAgent: string | null; username: string | null; password: string | null; headers: string | null; cookies: string | null; cookieScopes: Array<ExtensionCookieScope> | null; proxy: string | null; deferCookies?: boolean };
    result: MetadataResponse;
  };
  fetch_media_metadata: {
    args: { url: string; cookieFile: string | null; cookieBrowser: string | null; cookieBrowserProfile: string | null; userAgent: string | null; username: string | null; password: string | null; headers: string | null; cookies: string | null; proxy: string | null };
    result: MediaMetadata;
  };
  fetch_media_playlist_metadata: {
    args: { url: string; cookieFile: string | null; cookieBrowser: string | null; cookieBrowserProfile: string | null; userAgent: string | null; username: string | null; password: string | null; headers: string | null; cookies: string | null; proxy: string | null };
    result: MediaPlaylistMetadata;
  };
  inspect_torrent: {
    args: {
      source: string;
      id: string;
      cache?: boolean;
      proxy?: string;
      headers?: string;
      cookies?: string;
      cookieScopes?: Array<ExtensionCookieScope>;
      torrent?: boolean;
    };
    result: TorrentMetadata;
  };
  copy_torrent_metadata: {
    args: { sourceId: string; targetId: string; expectedInfoHash?: string };
    result: string;
  };
  remove_torrent_metadata: {
    args: { id: string };
    result: void;
  };
 get_aria2_engine_status: { args: undefined; result: EngineStatusItem };
 get_ytdlp_engine_status: { args: undefined; result: EngineStatusItem };
 get_ffmpeg_engine_status: { args: undefined; result: EngineStatusItem };
 get_quickjs_engine_status: { args: undefined; result: EngineStatusItem };
  reveal_in_file_manager: { args: { path: string }; result: void };
  open_downloaded_file: { args: { path: string }; result: void };
  /** True when the pause won; false when a terminal/inactive lifecycle won. */
  pause_download: { args: { id: string }; result: boolean };
  stop_and_save_live_recording: { args: { id: string }; result: boolean };
  resume_download: { args: { id: string; queueId: string; lifecycleGeneration?: string }; result: boolean };
  submit_download_removals: { args: { ids: string[]; deleteAssets: boolean }; result: DownloadRemovalJob[] };
  list_download_removals: { args: undefined; result: DownloadRemovalJob[] };
  resume_download_removals: { args: undefined; result: void };
  retry_download_removal: { args: { id: string }; result: DownloadRemovalJob };
  remove_download: {
    args: {
      id: string;
      deleteAssets: boolean;
      preserveResumable?: boolean;
      redownload?: boolean;
      expectedLifecycleGeneration?: string;
      assetRemovalPolicy?: DownloadAssetRemovalPolicy;
    };
    result: void;
  };
  get_download_primary_path: { args: { id: string }; result: string | null };
  detach_download_for_reconfigure: { args: { id: string }; result: void };
  clear_torrent_removal_paths: { args: { id: string }; result: void };
  reconcile_torrent_removal_reservations: { args: undefined; result: number };
  begin_dock_badge_session: { args: undefined; result: number };
  update_dock_badge: { args: { count: number; generation: number; session: number }; result: void };
  get_platform_info: { args: undefined; result: PlatformInfo };
  approve_download_root: { args: { path: string }; result: string };
  set_prevent_sleep: { args: { prevent: boolean }; result: void };
  set_power_preferences: {
    args: { preventSystemSleep: boolean; preventDisplaySleep: boolean };
    result: void;
  };
  perform_system_action: { args: { action: PostQueueAction; force: boolean }; result: void };
  ack_schedule_trigger: { args: { action: 'start' | 'stop'; key: string; runKey: string }; result: void };
  set_concurrent_limit: { args: { limit: number }; result: void };
  set_queue_concurrency_limits: { args: { limits: QueueConcurrencyConfig[] }; result: void };
  set_download_speed_limit: { args: { id: string; limit: string | null }; result: void };
  set_torrent_upload_limit: { args: { id: string; limit: string | null }; result: void };
  set_torrent_peer_options: {
    args: { id: string; max_peers: number | null; peer_speed_limit: string | null };
    result: void;
  };
  get_torrent_peers: { args: { id: string }; result: TorrentPeerDiagnostics };
  get_torrent_file_progress: { args: { id: string }; result: TorrentFileProgressSnapshot };
  get_torrent_piece_progress: { args: { id: string }; result: TorrentPieceProgressSnapshot };
  get_torrent_file_selection: { args: { id: string }; result: TorrentFileSelectionSnapshot };
  set_torrent_file_selection: { args: { id: string; selected_indices: number[] | null }; result: TorrentFileSelectionSnapshot };
  get_torrent_details: { args: { id: string }; result: TorrentDetails };
  get_torrent_availability: { args: { id: string }; result: TorrentAvailabilitySnapshot };
  verify_torrent_data: { args: { id: string }; result: void };
  get_torrent_magnet_link: { args: { id: string }; result: string };
  export_torrent_metadata: { args: { id: string; destination: string }; result: void };
  move_torrent_data: { args: { id: string; destination: string; sessionId?: string }; result: void };
  cancel_torrent_move_data: { args: { id: string; sessionId?: string }; result: void };
  get_torrent_web_seeds: { args: { id: string }; result: TorrentWebSeed[] };
  set_torrent_web_seeds: { args: { id: string; seeds: TorrentWebSeed[] }; result: TorrentWebSeed[] };
  set_torrent_max_open_files: { args: { max_open_files: number }; result: void };
  set_torrent_overall_upload_limit: { args: { limit: string | null }; result: void };
  set_global_speed_limit: { args: { limit: string | null }; result: void };
  request_automation_permission: { args: undefined; result: void };
  check_automation_permission: { args: undefined; result: void };
  open_automation_settings: { args: undefined; result: void };
  check_media_cookie_browser_access: {
    args: { cookieBrowser: string | null; cookieBrowserProfile?: string | null };
    result: MediaCookieBrowserAccessStatus;
  };
  open_browser_cookie_access_settings: { args: undefined; result: void };
  get_free_space: { args: { path: string }; result: string };
  set_keychain_password: { args: { id: string; password: string }; result: void };
  get_keychain_password: { args: { id: string }; result: string };
  delete_keychain_password: { args: { id: string }; result: void };
  save_site_login: {
    args: { id: string; urlPattern: string; username: string; password: string };
    result: void;
  };
  delete_site_login: { args: { id: string }; result: void };
  inspect_download_target: { args: { path: string }; result: DownloadTargetInfo };
  toggle_tray_icon: { args: { show: boolean }; result: void };
  set_hide_dock_icon_when_closed: { args: { enabled: boolean }; result: void };
  set_macos_visibility_mode: {
    args: { mode: MacOsVisibilityMode; hideDockIconWhenClosed: boolean };
    result: void;
  };
  has_startup_tray_warning: { args: undefined; result: boolean };
  mark_frontend_core_ready: { args: undefined; result: void };
  take_pending_tray_action: { args: undefined; result: PendingTrayAction | null };
  claim_pending_tray_action: { args: { id: string }; result: TrayActionClaim };
  record_tray_action_result: {
    args: {
      id: string;
      failedCount: number;
      operationFailed: boolean;
      persistenceFailed: boolean;
    };
    result: void;
  };
  acknowledge_tray_action: {
    args: {
      id: string;
      failedCount: number;
      operationFailed: boolean;
      persistenceFailed: boolean;
    };
    result: void;
  };
  set_tray_menu_labels: {
    args: {
      show: string;
      pauseAll: string;
      resumeAll: string;
      quit: string;
      status?: string | null;
      tooltip?: string | null;
      addFromClipboard?: string;
      toggleSpeedLimit?: string;
    };
    result: void;
  };
  update_extension_status_snapshot: {
    args: { status: ExtensionDesktopStatus };
    result: void;
  };
  get_start_at_login: { args: undefined; result: LoginStartStatus };
  set_start_at_login: { args: { enabled: boolean }; result: LoginStartStatus };
  open_login_items_settings: { args: undefined; result: void };
  set_extension_pairing_token: { args: { token: string }; result: void };
  get_extension_server_port: { args: undefined; result: number | null };
  hydrate_extension_pairing_token: { args: undefined; result: PairingTokenHydration };
  get_session_pairing_token: { args: undefined; result: PairingTokenHydration };
  authorize_keychain_access: { args: undefined; result: void };
  regenerate_pairing_token: { args: undefined; result: PairingTokenHydration };
  grant_keychain_access: { args: { requestId: string }; result: void };
  get_keychain_grant_status: { args: { requestId: string }; result: KeychainGrantStatus };
  accept_keychain_grant: { args: { requestId: string }; result: PairingTokenHydration };
  abandon_keychain_grant: { args: { requestId: string }; result: PairingTokenHydration | null };
  acknowledge_pairing_token_change: { args: undefined; result: void };
  set_extension_frontend_ready: { args: { ready: boolean }; result: void };
  ack_frontend_exit: { args: { requestId: string }; result: void };
  mark_frontend_exit_ready: { args: Record<string, never>; result: void };
  reject_frontend_exit: { args: { requestId: string }; result: void };
  ack_frontend_exit_finalization: { args: { requestId: string; succeeded: boolean }; result: void };
  ack_extension_download: { args: { requestId: string }; result: void };
  ack_extension_media_discovery: { args: { requestId: string }; result: void };
  fail_extension_media_discovery: { args: { requestId: string }; result: void };
  show_main_window: { args: undefined; result: void };
  get_system_proxy: { args: undefined; result: string | null };
  test_proxy_connection: { args: { proxy: string }; result: ProxyTestResult };
  compute_download_checksum: {
    args: {
      downloadId: string;
      destination: string;
      filename: string;
      algorithm: string;
      expectedDigest: string | null;
    };
    result: ChecksumVerificationResult;
  };
  get_file_category: { args: { filename: string }; result: DownloadCategory };
  check_for_updates: { args: { proxy?: string | null } | undefined; result: ReleaseCheckOutcome };
  install_app_update: { args: { onProgress: Channel<AppUpdateProgressEvent>; version: string; proxy?: string | null }; result: void };
  download_package_update: {
    args: { onProgress: Channel<AppUpdateProgressEvent>; version: string; proxy?: string | null };
    result: DownloadedUpdatePackage;
  };
  open_downloaded_update_package: {
    args: { version: string; revealOnly: boolean };
    result: void;
  };
  get_supported_media_domains: { args: undefined; result: string[] };
  is_supported_media: { args: { url: string }; result: boolean };
  db_save_settings: { args: { data: string }; result: void };
  db_load_settings: { args: undefined; result: string | null };
  canonicalize_torrent_network_setting: {
    args: { field: string; value: string };
    result: string;
  };
  db_get_all_downloads: { args: undefined; result: string[] };
  db_replace_downloads: { args: { data: string }; result: void };
  db_commit_download_state: {
    args: { downloadsData: string; queuesData: string; groups?: DownloadGroup[] };
    result: void;
  };
  db_get_all_queues: { args: undefined; result: string[] };
  db_get_download_groups: { args: undefined; result: DownloadGroup[] };
  db_replace_queues: { args: { data: string }; result: void };
  create_category_directories: {
    args: { baseFolder: string; subfolders: Record<string, string> };
    result: void;
  };
  export_logs: { args: { destination?: string }; result: string };
  read_logs: { args: { limit: number }; result: string[] };
  clear_logs: { args: undefined; result: void };
  toggle_log_pause: { args: { pause: boolean }; result: void };
  is_log_paused: { args: undefined; result: boolean };
  set_log_stream_active: { args: { active: boolean }; result: void };
  get_pending_order: { args: { queueId: string | null }; result: string[] };
  enqueue_download: { args: { item: EnqueueItem }; result: EnqueueAccepted };
  cancel_enqueue_generation: { args: { id: string; generation: string }; result: void };
  enqueue_many: { args: { items: EnqueueItem[] }; result: import('./bindings/EnqueueResult').EnqueueResult[] };
  move_in_queue: { args: { id: string; queueId: string; direction: 'up' | 'down' }; result: string[] };
  move_many_in_queue: { args: { ids: string[]; queueId: string; direction: 'up' | 'down'; targetIndex?: number }; result: string[] };
  begin_queue_dispatch_hold: { args: { queueId: string }; result: string };
  renew_queue_dispatch_hold: { args: { queueId: string; token: string }; result: boolean };
  end_queue_dispatch_hold: { args: { queueId: string; token: string }; result: boolean };
  remove_from_queue: { args: { id: string }; result: boolean };
  open_download_properties_window: { args: { id: string }; result: string };
  get_properties_window_download_id: { args: undefined; result: string };
  properties_window_send_ready: { args: { sessionId: string }; result: void };
  properties_window_reveal: { args: { sessionId?: string }; result: void };
  properties_window_send_action: { args: { sessionId: string; requestId: number; action: string; payload?: unknown }; result: void };
  validate_properties_window_request: { args: { windowLabel: string; downloadId: string; sessionId: string; requestId?: number }; result: void };
  close_download_properties_window: { args: { id: string }; result: void };
  properties_window_registry_remove_for_download: { args: { id: string }; result: void };
};

type CommandName = keyof CommandMap;
type CommandArgs<K extends CommandName> = CommandMap[K]['args'];
type CommandResult<K extends CommandName> = CommandMap[K]['result'];

export function invokeCommand<K extends CommandName>(
  command: K,
  ...args: CommandArgs<K> extends undefined
    ? []
    : undefined extends CommandArgs<K>
      ? [args?: CommandArgs<K>]
      : [args: CommandArgs<K>]
): Promise<CommandResult<K>> {
  return tauriInvoke<CommandResult<K>>(command, args[0]).catch(err => {
    void logError(`Invoke command ${command} failed: ${err}`).catch(() => undefined);
    throw err;
  });
}

type EventMap = {
  'schedule-trigger': { action: 'start' | 'stop'; key: string; runKey: string; queueIds?: string[] | null; sequence?: number };
  'schedule-trigger-cleared': { runKey: string };
  'download-progress': DownloadProgressEvent;
  'download-progress-invalidated': {
    id: string;
    lifecycleGeneration: string;
    progressCheckpointEpoch: string;
  };
  'download-removal': DownloadRemovalJob;
  'download-allocation': DownloadAllocationEvent;
  'download-state': DownloadStateEvent;
  'torrent-move-progress': import('./bindings/TorrentMoveProgressEvent').TorrentMoveProgressEvent;
  'download-complete': string;
  'download-failed': string;
  'extension-add-download': ExtensionDownload;
  'extension-media-discovery': ExtensionMediaDiscoveryUpdate;
  'deep-link-add-download': string;
  'deep-link-add-download-context': DeepLinkHandoffPayload;
  'tray-action-available': null;
  'tray-action-result': TrayActionResult;
  'app-exit-requested': { requestId: string; hasPendingTrayActions?: boolean };
  'app-exit-cancelled': {
    requestId: string;
    reason:
      | 'rejected'
      | 'timeout'
      | 'signal-failed'
      | 'media-shutdown-failed'
      | 'media-shutdown-deadline-expired'
      | 'aria2-handoff-drain-failed'
      | 'aria2-shutdown-deadline-expired'
      | 'terminal-journal-failed'
      | 'update-install-failed';
    interruptedMediaIds: string[];
  };
  'app-exit-media-recovery-complete': { requestId: string; interruptedMediaIds: string[] };
  'app-exit-final-flush-requested': { requestId: string; isUpdate: boolean };
};

export function listenEvent<K extends keyof EventMap>(
  event: K,
  handler: EventCallback<EventMap[K]>,
): Promise<UnlistenFn> {
  return tauriListen<EventMap[K]>(event, handler);
}
