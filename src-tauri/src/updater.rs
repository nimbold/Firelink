use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};
use ts_rs::TS;

pub const APP_UPDATE_PROGRESS_EVENT: &str = "app-update-progress";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, TS)]
#[ts(export, export_to = "../../src/bindings/")]
pub enum UpdateManualReason {
    PortableInstall,
    LinuxSystemPackage,
    MacOsTranslocated,
    ReadOnlyInstallLocation,
    UpdaterNotConfigured,
    UnsupportedPlatform,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(tag = "type")]
#[ts(export, export_to = "../../src/bindings/")]
pub enum UpdateInstallCapability {
    SelfUpdate,
    ManualOnly { reason: UpdateManualReason },
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(tag = "stage")]
#[ts(export, export_to = "../../src/bindings/")]
pub enum AppUpdateProgressEvent {
    Downloading {
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
    },
    Verifying,
    PreparingRestart,
    Installing,
}

pub(crate) struct AvailableUpdaterRelease {
    pub version: String,
    pub release_notes: Option<String>,
    pub published_at: Option<String>,
}

struct PendingUpdateEntry {
    update: Update,
}

#[derive(Default)]
pub struct PendingAppUpdateState {
    pending: tokio::sync::Mutex<Option<PendingUpdateEntry>>,
    in_progress: Arc<AtomicBool>,
}

struct InstallInProgressGuard {
    flag: Arc<AtomicBool>,
}

impl InstallInProgressGuard {
    fn try_acquire(flag: &Arc<AtomicBool>) -> Result<Self, String> {
        if flag
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("An application update is already in progress.".to_string());
        }
        Ok(Self {
            flag: Arc::clone(flag),
        })
    }
}

impl Drop for InstallInProgressGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

pub(crate) fn is_valid_updater_pubkey(pubkey: &str) -> bool {
    let trimmed = pubkey.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Ok(decoded_bytes) = base64::engine::general_purpose::STANDARD.decode(trimmed) else {
        return false;
    };
    let Ok(decoded_text) = std::str::from_utf8(&decoded_bytes) else {
        return false;
    };
    let mut lines = decoded_text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    let Some(comment_line) = lines.next() else {
        return false;
    };
    let Some(payload_line) = lines.next() else {
        return false;
    };
    if !comment_line.starts_with("untrusted comment:") {
        return false;
    }
    let Ok(key_bytes) = base64::engine::general_purpose::STANDARD.decode(payload_line) else {
        return false;
    };
    key_bytes.len() == 42 && &key_bytes[..2] == b"Ed"
}

pub(crate) fn is_updater_pubkey_configured(app_handle: &tauri::AppHandle) -> bool {
    let Some(updater_cfg) = app_handle.config().plugins.0.get("updater") else {
        return false;
    };
    let Some(pubkey) = updater_cfg.get("pubkey").and_then(serde_json::Value::as_str) else {
        return false;
    };
    is_valid_updater_pubkey(pubkey)
}

fn is_dir_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    tempfile::NamedTempFile::new_in(dir).is_ok()
}

#[cfg(any(target_os = "macos", test))]
fn find_enclosing_app_bundle(exe_path: &Path) -> Option<PathBuf> {
    for ancestor in exe_path.ancestors() {
        if ancestor
            .extension()
            .and_then(OsStr::to_str)
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
        {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn is_mount_read_only(path: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) else {
        return true;
    };
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 {
        return true;
    }
    (stat.f_flag & libc::ST_RDONLY as libc::c_ulong) != 0
}

#[cfg(any(target_os = "macos", test))]
fn detect_macos_capability_with_ro_check(
    exe_path: Option<&Path>,
    is_read_only: impl FnOnce(&Path) -> bool,
) -> UpdateInstallCapability {
    let Some(exe) = exe_path else {
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::ReadOnlyInstallLocation,
        };
    };

    let normalized = exe.to_string_lossy();
    if normalized.contains("/AppTranslocation/") {
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::MacOsTranslocated,
        };
    }

    let Some(bundle_dir) = find_enclosing_app_bundle(exe) else {
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::ReadOnlyInstallLocation,
        };
    };

    let Some(parent_dir) = bundle_dir.parent() else {
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::ReadOnlyInstallLocation,
        };
    };

    if is_read_only(parent_dir) {
        UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::ReadOnlyInstallLocation,
        }
    } else {
        UpdateInstallCapability::SelfUpdate
    }
}

#[cfg(target_os = "macos")]
fn detect_macos_capability_for_exe(exe_path: Option<&Path>) -> UpdateInstallCapability {
    detect_macos_capability_with_ro_check(exe_path, |dir| !dir.is_dir() || is_mount_read_only(dir))
}

#[cfg(any(target_os = "windows", test))]
fn detect_windows_capability_for_portable(
    is_portable: bool,
    exe_path: Option<&Path>,
) -> UpdateInstallCapability {
    if is_portable {
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::PortableInstall,
        };
    }
    if exe_path
        .and_then(Path::parent)
        .is_some_and(|parent| parent.join(crate::storage::PORTABLE_MARKER).is_file())
    {
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::PortableInstall,
        };
    }
    UpdateInstallCapability::SelfUpdate
}

#[cfg(any(target_os = "linux", test))]
fn detect_linux_capability_for_appimage(appimage_env: Option<&OsStr>) -> UpdateInstallCapability {
    let Some(raw) = appimage_env else {
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::LinuxSystemPackage,
        };
    };
    if raw.is_empty() {
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::LinuxSystemPackage,
        };
    }
    let appimage_path = Path::new(raw);
    if !appimage_path.is_file() {
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::LinuxSystemPackage,
        };
    }
    let Some(parent_dir) = appimage_path.parent() else {
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::ReadOnlyInstallLocation,
        };
    };
    if is_dir_writable(parent_dir) {
        UpdateInstallCapability::SelfUpdate
    } else {
        UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::ReadOnlyInstallLocation,
        }
    }
}

pub(crate) fn detect_install_capability(app_handle: &tauri::AppHandle) -> UpdateInstallCapability {
    if !is_updater_pubkey_configured(app_handle) {
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::UpdaterNotConfigured,
        };
    }

    #[cfg(target_os = "macos")]
    {
        let exe = std::env::current_exe().ok();
        return detect_macos_capability_for_exe(exe.as_deref());
    }

    #[cfg(target_os = "windows")]
    {
        let is_portable = app_handle
            .try_state::<crate::storage::StorageLayout>()
            .is_some_and(|layout| layout.is_portable());
        let exe = std::env::current_exe().ok();
        return detect_windows_capability_for_portable(is_portable, exe.as_deref());
    }

    #[cfg(target_os = "linux")]
    {
        let appimage_env = std::env::var_os("APPIMAGE");
        return detect_linux_capability_for_appimage(appimage_env.as_deref());
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::UnsupportedPlatform,
        }
    }
}

fn build_updater(
    app_handle: &tauri::AppHandle,
    proxy: Option<&str>,
) -> Result<tauri_plugin_updater::Updater, String> {
    crate::ensure_reqwest_crypto_provider();
    let route = crate::network::NetworkRoute::from_proxy(proxy);
    let mut builder = app_handle.updater_builder();

    match route {
        crate::network::NetworkRoute::Inherited => {}
        crate::network::NetworkRoute::Direct => {
            builder = builder.no_proxy();
        }
        crate::network::NetworkRoute::Proxy(proxy_value) => {
            let parsed = url::Url::parse(&proxy_value).map_err(|error| {
                crate::redact_sensitive_text(&format!("invalid proxy URL: {error}"))
            })?;
            builder = builder.proxy(parsed);
        }
    }

    builder
        .build()
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))
}

async fn check_with_timeout(
    updater: &tauri_plugin_updater::Updater,
) -> Result<Option<Update>, String> {
    tokio::time::timeout(Duration::from_secs(15), updater.check())
        .await
        .map_err(|_| "Update check timed out after 15 seconds.".to_string())?
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))
}

pub(crate) async fn check_updater_endpoint(
    app_handle: &tauri::AppHandle,
    proxy: Option<&str>,
) -> Result<Option<AvailableUpdaterRelease>, String> {
    let updater = build_updater(app_handle, proxy)?;
    let update = check_with_timeout(&updater).await?;

    let state = app_handle.state::<PendingAppUpdateState>();
    let mut guard = state.pending.lock().await;
    match update {
        Some(update) => {
            let summary = AvailableUpdaterRelease {
                version: update.version.clone(),
                release_notes: update.body.clone(),
                published_at: update.date.map(|d| d.to_string()),
            };
            *guard = Some(PendingUpdateEntry { update });
            Ok(Some(summary))
        }
        None => {
            *guard = None;
            Ok(None)
        }
    }
}

#[tauri::command]
pub async fn install_app_update(
    caller: tauri::WebviewWindow,
    app_handle: tauri::AppHandle,
    proxy: Option<String>,
) -> Result<(), String> {
    crate::properties_window::ensure_main_window(&caller)?;

    let capability = detect_install_capability(&app_handle);
    if capability != UpdateInstallCapability::SelfUpdate {
        return Err("In-app update installation is not supported for this installation.".to_string());
    }

    let state = app_handle.state::<PendingAppUpdateState>();
    let _in_progress_guard = InstallInProgressGuard::try_acquire(&state.in_progress)?;

    let pending_entry = {
        let mut guard = state.pending.lock().await;
        guard.take()
    };

    let update = match pending_entry {
        Some(entry) => entry.update,
        None => {
            let updater = build_updater(&app_handle, proxy.as_deref())?;
            check_with_timeout(&updater)
                .await?
                .ok_or_else(|| "No update is currently available.".to_string())?
        }
    };

    let downloaded_total = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let last_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(1)));

    let app_for_chunk = app_handle.clone();
    let downloaded_for_chunk = Arc::clone(&downloaded_total);
    let last_emit_for_chunk = Arc::clone(&last_emit);

    let app_for_finish = app_handle.clone();
    let downloaded_for_finish = Arc::clone(&downloaded_total);

    let bytes = update
        .download(
            move |chunk_len, content_length| {
                let total_downloaded = downloaded_for_chunk
                    .fetch_add(chunk_len as u64, Ordering::Relaxed)
                    + chunk_len as u64;
                let now = Instant::now();
                let should_emit = {
                    let mut last = last_emit_for_chunk
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    if now.duration_since(*last) >= Duration::from_millis(100)
                        || content_length.is_some_and(|total| total_downloaded >= total)
                    {
                        *last = now;
                        true
                    } else {
                        false
                    }
                };
                if should_emit {
                    let _ = app_for_chunk.emit(
                        APP_UPDATE_PROGRESS_EVENT,
                        AppUpdateProgressEvent::Downloading {
                            downloaded_bytes: total_downloaded,
                            total_bytes: content_length,
                        },
                    );
                }
            },
            move || {
                let _ = downloaded_for_finish.load(Ordering::Relaxed);
                let _ = app_for_finish.emit(
                    APP_UPDATE_PROGRESS_EVENT,
                    AppUpdateProgressEvent::Verifying,
                );
            },
        )
        .await
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;

    #[cfg(target_os = "windows")]
    {
        let _ = app_handle.emit(
            APP_UPDATE_PROGRESS_EVENT,
            AppUpdateProgressEvent::PreparingRestart,
        );
        let shutdown_generation = crate::prepare_for_update_shutdown(&app_handle, false).await;

        let _ = app_handle.emit(
            APP_UPDATE_PROGRESS_EVENT,
            AppUpdateProgressEvent::Installing,
        );
        let install_result = tokio::task::spawn_blocking(move || update.install(bytes))
            .await
            .map_err(|error| format!("Update installer task failed: {error}"))
            .and_then(|res| res.map_err(|error| crate::redact_sensitive_text(&error.to_string())));

        if let Err(error) = install_result {
            crate::recover_from_failed_update_shutdown(&app_handle, shutdown_generation);
            return Err(error);
        }

        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = app_handle.emit(
            APP_UPDATE_PROGRESS_EVENT,
            AppUpdateProgressEvent::Installing,
        );
        tokio::task::spawn_blocking(move || update.install(bytes))
            .await
            .map_err(|error| format!("Update installer task failed: {error}"))?
            .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;

        let _ = app_handle.emit(
            APP_UPDATE_PROGRESS_EVENT,
            AppUpdateProgressEvent::PreparingRestart,
        );
        let _ = crate::prepare_for_update_shutdown(&app_handle, true).await;
        app_handle.restart();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_updater_pubkey_requires_valid_minisign_ed25519_format() {
        assert!(!is_valid_updater_pubkey(""));
        assert!(!is_valid_updater_pubkey("   "));
        assert!(!is_valid_updater_pubkey("not!valid!base64"));
        assert!(!is_valid_updater_pubkey("dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduCg=="));

        let mut payload = vec![0u8; 42];
        payload[..2].copy_from_slice(b"Ed");
        let payload_b64 = base64::engine::general_purpose::STANDARD.encode(&payload);
        let pubkey_text = format!("untrusted comment: minisign public key\n{payload_b64}\n");
        let pubkey_b64 = base64::engine::general_purpose::STANDARD.encode(pubkey_text.as_bytes());
        assert!(is_valid_updater_pubkey(&pubkey_b64));

        // Wrong algorithm tag
        payload[..2].copy_from_slice(b"RW");
        let wrong_alg_b64 = base64::engine::general_purpose::STANDARD.encode(&payload);
        let wrong_alg_text = format!("untrusted comment: minisign public key\n{wrong_alg_b64}\n");
        let wrong_alg = base64::engine::general_purpose::STANDARD.encode(wrong_alg_text.as_bytes());
        assert!(!is_valid_updater_pubkey(&wrong_alg));
    }

    #[test]
    fn macos_capability_detects_translocation_and_read_only_mounts() {
        let translocated = Path::new(
            "/private/var/folders/xx/AppTranslocation/1234/d/Firelink.app/Contents/MacOS/firelink",
        );
        assert_eq!(
            detect_macos_capability_with_ro_check(Some(translocated), |_| false),
            UpdateInstallCapability::ManualOnly {
                reason: UpdateManualReason::MacOsTranslocated
            }
        );

        let temp_dir = tempfile::tempdir().expect("tempdir");
        let exe_path = temp_dir
            .path()
            .join("Firelink.app/Contents/MacOS/firelink");
        std::fs::create_dir_all(exe_path.parent().expect("parent")).expect("mkdir");
        assert_eq!(
            detect_macos_capability_with_ro_check(Some(&exe_path), |_| false),
            UpdateInstallCapability::SelfUpdate
        );
        assert_eq!(
            detect_macos_capability_with_ro_check(Some(&exe_path), |_| true),
            UpdateInstallCapability::ManualOnly {
                reason: UpdateManualReason::ReadOnlyInstallLocation
            }
        );

        let non_bundle = temp_dir.path().join("firelink");
        assert_eq!(
            detect_macos_capability_with_ro_check(Some(&non_bundle), |_| false),
            UpdateInstallCapability::ManualOnly {
                reason: UpdateManualReason::ReadOnlyInstallLocation
            }
        );
    }

    #[test]
    fn windows_capability_blocks_portable_installs() {
        let temp_dir = tempfile::tempdir().expect("tempdir");
        let exe_path = temp_dir.path().join("firelink.exe");

        assert_eq!(
            detect_windows_capability_for_portable(true, Some(&exe_path)),
            UpdateInstallCapability::ManualOnly {
                reason: UpdateManualReason::PortableInstall
            }
        );

        assert_eq!(
            detect_windows_capability_for_portable(false, Some(&exe_path)),
            UpdateInstallCapability::SelfUpdate
        );

        std::fs::write(temp_dir.path().join(crate::storage::PORTABLE_MARKER), b"portable")
            .expect("write marker");
        assert_eq!(
            detect_windows_capability_for_portable(false, Some(&exe_path)),
            UpdateInstallCapability::ManualOnly {
                reason: UpdateManualReason::PortableInstall
            }
        );
    }

    #[test]
    fn linux_capability_distinguishes_appimage_from_system_package() {
        assert_eq!(
            detect_linux_capability_for_appimage(None),
            UpdateInstallCapability::ManualOnly {
                reason: UpdateManualReason::LinuxSystemPackage
            }
        );
        assert_eq!(
            detect_linux_capability_for_appimage(Some(OsStr::new(""))),
            UpdateInstallCapability::ManualOnly {
                reason: UpdateManualReason::LinuxSystemPackage
            }
        );

        let temp_dir = tempfile::tempdir().expect("tempdir");
        let missing_appimage = temp_dir.path().join("missing.AppImage");
        assert_eq!(
            detect_linux_capability_for_appimage(Some(missing_appimage.as_os_str())),
            UpdateInstallCapability::ManualOnly {
                reason: UpdateManualReason::LinuxSystemPackage
            }
        );

        let appimage = temp_dir.path().join("Firelink.AppImage");
        std::fs::write(&appimage, b"appimage").expect("write appimage");
        assert_eq!(
            detect_linux_capability_for_appimage(Some(appimage.as_os_str())),
            UpdateInstallCapability::SelfUpdate
        );
    }
}
