use std::collections::HashMap;
#[cfg(any(target_os = "windows", test))]
use std::collections::{BTreeMap, BTreeSet};
#[cfg(any(target_os = "linux", test))]
use std::ffi::OsString;
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{Read, Write};
#[cfg(any(target_os = "windows", test))]
use std::io::{Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

static SYNTHESIZED_WEBKIT_FORCE_SHM: AtomicBool = AtomicBool::new(false);

pub fn mark_synthesized_webkit_force_shm() {
    SYNTHESIZED_WEBKIT_FORCE_SHM.store(true, Ordering::Release);
}

#[cfg(target_os = "linux")]
pub(crate) fn synthesized_webkit_force_shm() -> bool {
    SYNTHESIZED_WEBKIT_FORCE_SHM.load(Ordering::Acquire)
}

use base64::Engine;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{ipc::Channel, Manager};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};
use ts_rs::TS;

type UpdateProgress = Channel<AppUpdateProgressEvent>;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[ts(export, export_to = "../../src/bindings/")]
pub enum UpdatePackageKind {
    LinuxDeb,
    LinuxRpm,
    MacOsDmg,
    WindowsPortableZip,
}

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
    PortableAutoUpdate,
    PackageDownload { package_kind: UpdatePackageKind },
    ManualOnly { reason: UpdateManualReason },
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, TS)]
#[ts(export, export_to = "../../src/bindings/")]
pub struct DownloadedUpdatePackage {
    pub version: String,
    pub file_name: String,
    pub package_kind: UpdatePackageKind,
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
    pub history: Vec<(String, String)>,
    pub published_at: Option<String>,
}

struct VerifiedPackage {
    path: PathBuf,
    version: String,
    sha256: String,
    package_kind: UpdatePackageKind,
}

#[cfg(any(target_os = "windows", test))]
struct PortableStageDir(Option<PathBuf>);

#[cfg(any(target_os = "windows", test))]
impl PortableStageDir {
    fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }

    #[cfg(target_os = "windows")]
    fn path(&self) -> &Path {
        self.0.as_deref().expect("portable stage dir still armed")
    }

    fn disarm(&mut self) {
        self.0 = None;
    }
}

#[cfg(any(target_os = "windows", test))]
impl Drop for PortableStageDir {
    fn drop(&mut self) {
        if let Some(dir) = self.0.take() {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

enum UpdateAtExitPayload {
    TauriUpdate(Update, Vec<u8>),
    #[cfg(target_os = "windows")]
    WindowsPortable {
        install_dir: PathBuf,
        stage_dir: PortableStageDir,
        payload_dir: PathBuf,
        original_exe: PathBuf,
        swap: PortableSwap,
    },
}

pub(crate) struct UpdateAtExit {
    payload: Option<UpdateAtExitPayload>,
    progress: UpdateProgress,
    restart_after_apply: bool,
    #[cfg(target_os = "linux")]
    replaced_appimage: Option<AppImageTarget>,
    result: tokio::sync::oneshot::Sender<Result<(), String>>,
    _operation: InstallInProgressGuard,
}

pub struct PendingAppUpdateState {
    #[cfg(target_os = "linux")]
    appimage: Option<AppImageTarget>,
    downloaded_package: Mutex<Option<VerifiedPackage>>,
    in_progress: Arc<AtomicBool>,
    self_update_in_progress: Arc<AtomicBool>,
}

impl PendingAppUpdateState {
    /// True only while an in-app self-update or portable swap is in flight
    /// (not during passive `.dmg`/`.deb`/`.rpm` package downloads, which do not
    /// trigger an in-app restart).
    pub(crate) fn is_in_progress(&self) -> bool {
        self.self_update_in_progress.load(Ordering::Acquire)
    }
}

impl Default for PendingAppUpdateState {
    fn default() -> Self {
        Self {
            #[cfg(target_os = "linux")]
            appimage: running_appimage(),
            downloaded_package: Mutex::default(),
            in_progress: Arc::default(),
            self_update_in_progress: Arc::default(),
        }
    }
}

impl UpdateAtExit {
    pub(crate) fn should_restart_after_apply(&self) -> bool {
        self.restart_after_apply
    }

    pub(crate) fn is_windows_nsis(&self) -> bool {
        cfg!(target_os = "windows")
            && matches!(self.payload, Some(UpdateAtExitPayload::TauriUpdate(_, _)))
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn take_replaced_appimage(&mut self) -> Option<AppImageTarget> {
        self.replaced_appimage.take()
    }

    pub(crate) fn preparing_restart(&self) {
        let _ = self.progress.send(AppUpdateProgressEvent::PreparingRestart);
    }

    pub(crate) async fn apply(&mut self, app: &tauri::AppHandle) -> Result<(), String> {
        let progress = self.progress.clone();
        let payload = self.payload.take().expect("update applied once");
        let app = app.clone();
        let applied = tokio::task::spawn_blocking(move || {
            let db = app.state::<crate::db::DbState>();
            db.create_pre_update_backup(&app.package_info().version.to_string())
                .map_err(|error| {
                    format!("Could not back up the database before updating: {error}")
                })?;

            let _ = progress.send(AppUpdateProgressEvent::Installing);
            match payload {
                UpdateAtExitPayload::TauriUpdate(update, bytes) => {
                    #[cfg(target_os = "linux")]
                    {
                        let state = app.state::<PendingAppUpdateState>();
                        let target = state.appimage.as_ref().ok_or_else(|| {
                            "The running AppImage is no longer available.".to_string()
                        })?;
                        update.verify(&bytes).map_err(|error| {
                            format!("AppImage signature verification failed: {error}")
                        })?;
                        return replace_appimage_file(target, &bytes)
                            .map(Some)
                            .map_err(|error| format!("Could not replace the running AppImage: {error}"));
                    }
                    #[cfg(target_os = "windows")]
                    {
                        update
                            .verify(&bytes)
                            .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;
                        return launch_windows_nsis_installer(&bytes).map(|()| None::<PathBuf>);
                    }
                    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
                    update
                        .install(bytes)
                        .map(|()| None::<PathBuf>)
                        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))
                }
                #[cfg(target_os = "windows")]
                UpdateAtExitPayload::WindowsPortable {
                    install_dir,
                    mut stage_dir,
                    payload_dir,
                    original_exe,
                    swap,
                } => {
                    spawn_portable_swap_helper(
                        &install_dir,
                        stage_dir.path(),
                        &payload_dir,
                        &original_exe,
                        swap,
                    )?;
                    stage_dir.disarm();
                    Ok(None::<PathBuf>)
                }
            }
        })
        .await
        .map_err(|error| format!("Update installer task failed: {error}"))??;
        #[cfg(target_os = "linux")]
        {
            self.replaced_appimage = applied;
        }
        #[cfg(not(target_os = "linux"))]
        let _ = applied;
        Ok(())
    }

    pub(crate) fn complete(self, result: Result<(), String>) {
        let _ = self.result.send(result);
    }
}

struct InstallInProgressGuard {
    flag: Arc<AtomicBool>,
    self_update_flag: Option<Arc<AtomicBool>>,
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
            self_update_flag: None,
        })
    }

    fn try_acquire_self_update(state: &PendingAppUpdateState) -> Result<Self, String> {
        let mut guard = Self::try_acquire(&state.in_progress)?;
        state.self_update_in_progress.store(true, Ordering::Release);
        guard.self_update_flag = Some(Arc::clone(&state.self_update_in_progress));
        Ok(guard)
    }
}

impl Drop for InstallInProgressGuard {
    fn drop(&mut self) {
        if let Some(self_update) = &self.self_update_flag {
            self_update.store(false, Ordering::Release);
        }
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

pub(crate) fn read_updater_pubkey(app_handle: &tauri::AppHandle) -> Option<String> {
    let updater_cfg = app_handle.config().plugins.0.get("updater")?;
    let pubkey = updater_cfg.get("pubkey")?.as_str()?.trim();
    if is_valid_updater_pubkey(pubkey) {
        Some(pubkey.to_string())
    } else {
        None
    }
}

pub(crate) fn is_updater_pubkey_configured(app_handle: &tauri::AppHandle) -> bool {
    read_updater_pubkey(app_handle).is_some()
}

#[cfg(any(target_os = "linux", target_os = "windows", test))]
fn is_dir_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    tempfile::NamedTempFile::new_in(dir).is_ok()
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn find_enclosing_app_bundle(exe_path: &Path) -> Option<PathBuf> {
    let executables = exe_path.parent()?;
    let contents = executables.parent()?;
    let bundle = contents.parent()?;
    (executables.file_name() == Some(OsStr::new("MacOS"))
        && contents.file_name() == Some(OsStr::new("Contents"))
        && bundle
            .extension()
            .and_then(OsStr::to_str)
            .is_some_and(|extension| extension.eq_ignore_ascii_case("app")))
    .then(|| bundle.to_path_buf())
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
        return UpdateInstallCapability::PackageDownload {
            package_kind: UpdatePackageKind::MacOsDmg,
        };
    };

    let normalized = exe.to_string_lossy();
    if normalized.contains("/AppTranslocation/") {
        return UpdateInstallCapability::PackageDownload {
            package_kind: UpdatePackageKind::MacOsDmg,
        };
    }

    let Some(bundle_dir) = find_enclosing_app_bundle(exe) else {
        return UpdateInstallCapability::PackageDownload {
            package_kind: UpdatePackageKind::MacOsDmg,
        };
    };

    let Some(parent_dir) = bundle_dir.parent() else {
        return UpdateInstallCapability::PackageDownload {
            package_kind: UpdatePackageKind::MacOsDmg,
        };
    };

    if is_read_only(parent_dir) {
        UpdateInstallCapability::PackageDownload {
            package_kind: UpdatePackageKind::MacOsDmg,
        }
    } else {
        UpdateInstallCapability::SelfUpdate
    }
}

#[cfg(any(target_os = "macos", all(unix, test)))]
fn detect_macos_capability_for_exe_with_ro_check(
    exe_path: Option<&Path>,
    is_read_only: impl FnOnce(&Path) -> bool,
) -> UpdateInstallCapability {
    if let Some(exe) = exe_path {
        let exe_is_symlink = fs::symlink_metadata(exe)
            .is_ok_and(|meta| meta.file_type().is_symlink());
        let bundle_is_symlink = find_enclosing_app_bundle(exe)
            .and_then(|bundle| fs::symlink_metadata(bundle).ok())
            .is_some_and(|meta| meta.file_type().is_symlink());
        if exe_is_symlink || bundle_is_symlink || crate::path_has_symbolic_link_component(exe) {
            return UpdateInstallCapability::PackageDownload {
                package_kind: UpdatePackageKind::MacOsDmg,
            };
        }
    }
    detect_macos_capability_with_ro_check(exe_path, is_read_only)
}

#[cfg(target_os = "macos")]
fn detect_macos_capability_for_exe(exe_path: Option<&Path>) -> UpdateInstallCapability {
    detect_macos_capability_for_exe_with_ro_check(exe_path, |dir| {
        !dir.is_dir() || is_mount_read_only(dir)
    })
}

#[cfg(any(target_os = "windows", test))]
fn detect_windows_capability_with_writable_check(
    is_portable: bool,
    exe_path: Option<&Path>,
    is_writable: impl FnOnce(&Path) -> bool,
) -> UpdateInstallCapability {
    if is_portable
        || exe_path
            .and_then(Path::parent)
            .is_some_and(|parent| parent.join(crate::storage::PORTABLE_MARKER).is_file())
    {
        if exe_path
            .and_then(Path::parent)
            .is_some_and(is_writable)
        {
            return UpdateInstallCapability::PortableAutoUpdate;
        }
        return UpdateInstallCapability::PackageDownload {
            package_kind: UpdatePackageKind::WindowsPortableZip,
        };
    }
    UpdateInstallCapability::SelfUpdate
}

#[cfg(any(target_os = "windows", test))]
fn detect_windows_capability_for_portable(
    is_portable: bool,
    exe_path: Option<&Path>,
) -> UpdateInstallCapability {
    detect_windows_capability_with_writable_check(is_portable, exe_path, is_dir_writable)
}

#[cfg(any(target_os = "linux", test))]
fn parse_linux_os_release_package_kind(os_release: &str) -> Option<UpdatePackageKind> {
    let lower = os_release.to_ascii_lowercase();
    for line in lower.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("id=") || trimmed.starts_with("id_like=") {
            if trimmed.contains("debian") || trimmed.contains("ubuntu") || trimmed.contains("mint")
            {
                return Some(UpdatePackageKind::LinuxDeb);
            }
            if trimmed.contains("fedora")
                || trimmed.contains("rhel")
                || trimmed.contains("centos")
                || trimmed.contains("rocky")
                || trimmed.contains("almalinux")
                || trimmed.contains("suse")
            {
                return Some(UpdatePackageKind::LinuxRpm);
            }
        }
    }
    None
}

#[cfg(any(target_os = "linux", test))]
fn is_dpkg_status_installed(status_output: &str) -> bool {
    status_output.lines().any(|line| {
        let mut fields = line.split_whitespace();
        matches!(
            (fields.next(), fields.next(), fields.next(), fields.next()),
            (Some("install" | "hold"), Some("ok"), Some("installed"), None)
        )
    })
}

#[cfg(target_os = "linux")]
fn detect_linux_package_kind() -> Option<UpdatePackageKind> {
    if std::env::var_os("FLATPAK_ID").is_some()
        || Path::new("/.flatpak-info").exists()
        || std::env::var_os("SNAP").is_some()
        || std::env::current_exe()
            .ok()
            .is_some_and(|exe| exe.to_string_lossy().starts_with("/nix/store/"))
    {
        return None;
    }
    if std::process::Command::new("dpkg-query")
        .args(["-W", "-f=${Status}", "firelink"])
        .output()
        .is_ok_and(|out| {
            out.status.success()
                && is_dpkg_status_installed(&String::from_utf8_lossy(&out.stdout))
        })
    {
        return Some(UpdatePackageKind::LinuxDeb);
    }
    if std::process::Command::new("rpm")
        .args(["-q", "firelink"])
        .output()
        .is_ok_and(|out| out.status.success())
    {
        return Some(UpdatePackageKind::LinuxRpm);
    }
    if let Ok(os_release) = fs::read_to_string("/etc/os-release") {
        return parse_linux_os_release_package_kind(&os_release);
    }
    None
}

#[cfg(any(target_os = "linux", test))]
fn detect_linux_capability_for_appimage(
    appimage_env: Option<&OsStr>,
    in_appdir: bool,
    fallback_package_kind: Option<UpdatePackageKind>,
) -> UpdateInstallCapability {
    let system_fallback = || {
        if in_appdir {
            // Running from an extracted AppImage tree (or an AppImage whose
            // file was moved/removed while running) — do not offer a .deb/.rpm
            // download over an AppImage install.
            return UpdateInstallCapability::ManualOnly {
                reason: UpdateManualReason::ReadOnlyInstallLocation,
            };
        }
        match fallback_package_kind {
            Some(package_kind) => UpdateInstallCapability::PackageDownload { package_kind },
            None => UpdateInstallCapability::ManualOnly {
                reason: UpdateManualReason::LinuxSystemPackage,
            },
        }
    };

    let Some(raw) = appimage_env else {
        return system_fallback();
    };
    if raw.is_empty() {
        return system_fallback();
    }
    let appimage_path = Path::new(raw);
    if !appimage_path.is_file() {
        return system_fallback();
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
    if !matches!(
        (std::env::consts::OS, std::env::consts::ARCH),
        ("macos", "aarch64") | ("linux" | "windows", "x86_64")
    ) {
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::UnsupportedPlatform,
        };
    }
    if !is_updater_pubkey_configured(app_handle) {
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::UpdaterNotConfigured,
        };
    }

    #[cfg(target_os = "macos")]
    {
        let Ok(exe) = tauri::utils::platform::current_exe() else {
            return UpdateInstallCapability::PackageDownload {
                package_kind: UpdatePackageKind::MacOsDmg,
            };
        };
        return detect_macos_capability_for_exe(Some(exe.as_path()));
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
        let state = app_handle.state::<PendingAppUpdateState>();
        let appimage = state
            .appimage
            .as_ref()
            .filter(|target| target.check().is_ok());
        let in_appdir = state.appimage.is_some() || is_running_inside_appdir();
        let fallback_package_kind = if in_appdir {
            None
        } else {
            detect_linux_package_kind()
        };
        return detect_linux_capability_for_appimage(
            appimage.map(|target| target.path.as_os_str()),
            in_appdir,
            fallback_package_kind,
        );
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::UnsupportedPlatform,
        }
    }
}

fn configured_updater_endpoint(app: &tauri::AppHandle) -> Result<&str, String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("endpoints"))
        .and_then(|endpoints| endpoints.get(0))
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "No update manifest endpoint is configured.".to_string())
}

async fn load_update(
    app: &tauri::AppHandle,
    proxy: Option<&str>,
) -> Result<(Option<Update>, semver::Version), String> {
    let endpoint = configured_updater_endpoint(app)?;
    let proxy_bypass = crate::network::load_proxy_bypass(app).await;
    let metadata: serde_json::Value = fetch_release_json(endpoint, proxy, &proxy_bypass).await?;
    let version = metadata.get("version").and_then(serde_json::Value::as_str)
        .and_then(|value| semver::Version::parse(value.trim_start_matches('v')).ok())
        .filter(|version| version.pre.is_empty() && version.build.is_empty())
        .ok_or("Invalid stable release version in the update manifest.")?;
    let builder = app.updater_builder();
    // The default Windows hook hides windows and drops Tauri resources before
    // ShellExecute reports whether it launched. Keep them intact for recovery.
    #[cfg(target_os = "windows")]
    let builder = builder.on_before_exit(|| {});
    let update = builder
        .build()
        .and_then(|updater| updater.restore_update(metadata))
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;
    Ok((update, version))
}

pub(crate) enum UpdaterEndpointCheck {
    UpdateAvailable(AvailableUpdaterRelease),
    UpToDate { latest_version: String },
}

fn parse_latest_manifest_metadata(
    metadata: &serde_json::Value,
    current: &semver::Version,
) -> Result<UpdaterEndpointCheck, String> {
    let version = metadata
        .get("version")
        .and_then(serde_json::Value::as_str)
        .and_then(|value| semver::Version::parse(value.trim_start_matches(['v', 'V'])).ok())
        .filter(|version| version.pre.is_empty() && version.build.is_empty())
        .ok_or("Invalid stable release version in the update manifest.")?;
    if !version.cmp_precedence(current).is_gt() {
        return Ok(UpdaterEndpointCheck::UpToDate {
            latest_version: version.to_string(),
        });
    }
    let release_notes = metadata
        .get("notes")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    let published_at = metadata
        .get("pub_date")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    let history = metadata
        .get("history")
        .and_then(serde_json::Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(v, body)| Some((v.clone(), body.as_str()?.to_owned())))
        .collect();
    Ok(UpdaterEndpointCheck::UpdateAvailable(
        AvailableUpdaterRelease {
            version: version.to_string(),
            release_notes,
            history,
            published_at,
        },
    ))
}

pub(crate) async fn check_latest_manifest_metadata(
    app_handle: &tauri::AppHandle,
    proxy: Option<&str>,
) -> Result<UpdaterEndpointCheck, String> {
    let endpoint = configured_updater_endpoint(app_handle)?;
    let proxy_bypass = crate::network::load_proxy_bypass(app_handle).await;
    let metadata: serde_json::Value = fetch_release_json(endpoint, proxy, &proxy_bypass).await?;
    parse_latest_manifest_metadata(&metadata, &app_handle.package_info().version)
}

fn classify_missing_endpoint_update(
    manifest_version: &semver::Version,
    current: &semver::Version,
) -> Result<UpdaterEndpointCheck, String> {
    if manifest_version.cmp_precedence(current).is_gt() {
        return Err("Update manifest does not match the installed release.".to_string());
    }
    Ok(UpdaterEndpointCheck::UpToDate {
        latest_version: manifest_version.to_string(),
    })
}

pub(crate) async fn check_updater_endpoint(
    app_handle: &tauri::AppHandle,
    proxy: Option<&str>,
) -> Result<UpdaterEndpointCheck, String> {
    let (update, version) = load_update(app_handle, proxy).await?;
    let Some(update) = update else {
        return classify_missing_endpoint_update(&version, &app_handle.package_info().version);
    };
    validate_update_target(&update, &app_handle.package_info().version)?;
    Ok(UpdaterEndpointCheck::UpdateAvailable(AvailableUpdaterRelease {
        version: update.version,
        release_notes: update.body,
        history: update
            .raw_json
            .get("history")
            .and_then(serde_json::Value::as_object)
            .into_iter()
            .flatten()
            .filter_map(|(v, body)| Some((v.clone(), body.as_str()?.to_owned())))
            .collect(),
        published_at: update.date.map(|date| date.to_string()),
    }))
}

fn validate_update_target(update: &Update, current: &semver::Version) -> Result<(), String> {
    let version = newer_stable_version(&update.version, current)?;
    let asset = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => format!("Firelink_{version}_macOS-ARM64.app.tar.gz"),
        ("windows", "x86_64") => format!("Firelink_{version}_Windows-x64-setup.exe"),
        ("linux", "x86_64") => format!("Firelink-{version}-x86_64.AppImage"),
        _ => return Err("No updater payload is available for this platform.".to_string()),
    };
    if update.download_url.as_str() != release_asset_url(&version.to_string(), &asset) {
        return Err("The updater manifest contains an unexpected payload URL.".to_string());
    }
    Ok(())
}

fn verify_signed_sha256sums(
    sums_bytes: &[u8],
    sig_text: &str,
    pubkey_b64: &str,
    version: &str,
) -> Result<HashMap<String, String>, String> {
    let key_text = decode_tauri_signature_text(pubkey_b64)
        .map_err(|error| format!("Invalid updater public key: {error}"))?;
    let pk = minisign_verify::PublicKey::decode(&key_text)
        .map_err(|error| format!("Invalid updater public key: {error}"))?;
    let signature_text = decode_tauri_signature_text(sig_text)
        .map_err(|error| format!("Invalid SHA256SUMS signature: {error}"))?;
    let sig = minisign_verify::Signature::decode(&signature_text)
        .map_err(|error| format!("Invalid SHA256SUMS signature: {error}"))?;
    pk.verify(sums_bytes, &sig, false)
        .map_err(|error| format!("SHA256SUMS signature verification failed: {error}"))?;
    let mut signed_versions = sig
        .trusted_comment()
        .split('\t')
        .filter_map(|field| field.strip_prefix("version:"));
    if signed_versions.next() != Some(version) || signed_versions.next().is_some() {
        return Err("Signed release checksums are for a different version.".to_string());
    }

    let text = std::str::from_utf8(sums_bytes)
        .map_err(|_| "SHA256SUMS is not valid UTF-8.".to_string())?;
    let mut map = HashMap::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(2, char::is_whitespace);
        let Some(hash) = parts.next() else {
            continue;
        };
        let Some(rest) = parts.next() else {
            continue;
        };
        let file_name = rest.trim().trim_start_matches('*').trim_start_matches("./");
        if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) && !file_name.is_empty()
        {
            if map
                .insert(file_name.to_string(), hash.to_ascii_lowercase())
                .is_some()
            {
                return Err("Signed release checksums contain duplicate filenames.".to_string());
            }
        }
    }
    Ok(map)
}

pub(crate) fn decode_tauri_signature_text(encoded: &str) -> Result<String, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .map_err(|error| error.to_string())?;
    String::from_utf8(bytes).map_err(|error| error.to_string())
}

fn newer_stable_version(
    version: &str,
    current: &semver::Version,
) -> Result<semver::Version, String> {
    let version = semver::Version::parse(version)
        .map_err(|_| "The requested update version is invalid.".to_string())?;
    if !version.pre.is_empty()
        || !version.build.is_empty()
        || !version.cmp_precedence(current).is_gt()
    {
        return Err("The requested update must be a newer stable release.".to_string());
    }
    Ok(version)
}

fn release_asset_url(version: &str, name: &str) -> String {
    format!("https://github.com/nimbold/Firelink/releases/download/v{version}/{name}")
}

pub(crate) fn release_asset_filename_for_package(version: &str, kind: UpdatePackageKind) -> String {
    match kind {
        UpdatePackageKind::LinuxDeb => format!("Firelink_{version}_Linux-x64.deb"),
        UpdatePackageKind::LinuxRpm => format!("Firelink_{version}_Linux-x64.rpm"),
        UpdatePackageKind::MacOsDmg => format!("Firelink_{version}_macOS-ARM64.dmg"),
        UpdatePackageKind::WindowsPortableZip => {
            format!("Firelink_{version}_Windows-x64-portable.zip")
        }
    }
}

const MAX_UPDATE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_CHECKSUM_BYTES: u64 = 64 * 1024;
const MAX_RELEASE_JSON_BYTES: u64 = 2 * 1024 * 1024;

pub(crate) async fn fetch_release_json<T: serde::de::DeserializeOwned>(
    url: &str,
    proxy: Option<&str>,
    proxy_bypass: &str,
) -> Result<T, String> {
    let client = update_http_client(proxy, proxy_bypass, Duration::from_secs(15))?;
    let mut bytes = Vec::new();
    download_release_bytes(&client, url, MAX_RELEASE_JSON_BYTES, |chunk, _, _| {
        bytes.extend_from_slice(chunk);
        Ok(())
    })
    .await?;
    serde_json::from_slice(&bytes).map_err(|error| format!("Invalid release metadata: {error}"))
}

fn update_http_client(
    proxy: Option<&str>,
    proxy_bypass: &str,
    timeout: Duration,
) -> Result<reqwest::Client, String> {
    crate::ensure_reqwest_crypto_provider();
    crate::network::NetworkRoute::from_proxy(proxy)
        .configure_reqwest_with_bypass(
            reqwest::Client::builder()
                .user_agent("Firelink")
                .https_only(true)
                .connect_timeout(Duration::from_secs(15))
                .read_timeout(Duration::from_secs(30))
                .timeout(timeout),
            proxy_bypass,
        )?
        .build()
        .map_err(|error| crate::format_reqwest_builder_error(&error))
}

async fn download_release_bytes(
    client: &reqwest::Client,
    url: &str,
    limit: u64,
    mut write_chunk: impl FnMut(&[u8], u64, Option<u64>) -> Result<(), String>,
) -> Result<(), String> {
    let response = client
        .get(url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;
    let total_bytes = response.content_length();
    if total_bytes.is_some_and(|length| length > limit) {
        return Err("Update response exceeds its size limit.".to_string());
    }
    let mut downloaded_bytes = 0;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;
        downloaded_bytes += chunk.len() as u64;
        if downloaded_bytes > limit {
            return Err("Update response exceeds its size limit.".to_string());
        }
        write_chunk(&chunk, downloaded_bytes, total_bytes)?;
    }
    Ok(())
}

fn update_progress(channel: &UpdateProgress) -> impl FnMut(u64, Option<u64>) + '_ {
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    move |downloaded_bytes, total_bytes| {
        if last_emit.elapsed() >= Duration::from_millis(100)
            || total_bytes == Some(downloaded_bytes)
        {
            last_emit = Instant::now();
            let _ = channel.send(AppUpdateProgressEvent::Downloading {
                downloaded_bytes,
                total_bytes,
            });
        }
    }
}

async fn fetch_verified_sha256sums(
    app: &tauri::AppHandle,
    version: &str,
    proxy: Option<&str>,
) -> Result<HashMap<String, String>, String> {
    let pubkey = read_updater_pubkey(app)
        .ok_or_else(|| "Updater public key is not configured.".to_string())?;
    let proxy_bypass = crate::network::load_proxy_bypass(app).await;
    let metadata = update_http_client(proxy, &proxy_bypass, Duration::from_secs(15))?;
    let mut sums = Vec::new();
    let mut signature = Vec::new();
    for (name, buffer) in [
        ("SHA256SUMS", &mut sums),
        ("SHA256SUMS.sig", &mut signature),
    ] {
        download_release_bytes(
            &metadata,
            &release_asset_url(version, name),
            MAX_CHECKSUM_BYTES,
            |chunk, _, _| {
                buffer.extend_from_slice(chunk);
                Ok(())
            },
        )
        .await?;
    }
    let signature = std::str::from_utf8(&signature)
        .map_err(|_| "SHA256SUMS signature is not valid UTF-8.".to_string())?;
    verify_signed_sha256sums(&sums, signature, &pubkey, version)
}

pub(crate) async fn has_verified_signed_package_entry(
    app: &tauri::AppHandle,
    version: &str,
    package_kind: UpdatePackageKind,
    proxy: Option<&str>,
) -> Result<bool, String> {
    let filename = release_asset_filename_for_package(version, package_kind);
    let sums = fetch_verified_sha256sums(app, version, proxy).await?;
    Ok(sums.contains_key(&filename))
}

async fn download_verified_release_asset(
    app: &tauri::AppHandle,
    version: &str,
    name: &str,
    destination: &Path,
    channel: &UpdateProgress,
    proxy: Option<&str>,
) -> Result<(String, File), String> {
    let expected = fetch_verified_sha256sums(app, version, proxy)
        .await?
        .remove(name)
        .ok_or_else(|| format!("Release checksums do not contain an entry for '{name}'."))?;
    let directory = destination.parent().expect("package directory");
    #[cfg(target_os = "windows")]
    let tempfile = tempfile::Builder::new().make_in(directory, |path| {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_DELETE, FILE_SHARE_READ};
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
            .open(path)
    });
    #[cfg(not(target_os = "windows"))]
    let tempfile = tempfile::NamedTempFile::new_in(directory);
    let mut file =
        tempfile.map_err(|error| format!("Failed to create temporary update file: {error}"))?;
    let mut hash = Sha256::new();
    let mut progress = update_progress(channel);
    let proxy_bypass = crate::network::load_proxy_bypass(app).await;
    let client = update_http_client(proxy, &proxy_bypass, Duration::from_secs(30 * 60))?;
    download_release_bytes(
        &client,
        &release_asset_url(version, name),
        MAX_UPDATE_BYTES,
        |chunk, received, total| {
            file.write_all(chunk)
                .map_err(|error| format!("Failed writing update file: {error}"))?;
            hash.update(chunk);
            progress(received, total);
            Ok(())
        },
    )
    .await?;

    let _ = channel.send(AppUpdateProgressEvent::Verifying);
    if sha256_hex(hash) != expected {
        return Err(format!("Downloaded update checksum mismatch for '{name}'."));
    }
    file.as_file()
        .sync_all()
        .map_err(|error| format!("Failed flushing update file: {error}"))?;
    let file = file
        .persist_noclobber(destination)
        .map_err(|error| format!("Failed to finalize verified update file: {error}"))?;
    Ok((expected, file))
}

// An external updater may have already replaced this pathname while Firelink
// was running. Bind installation to the original file, and restart to the
// replacement we actually wrote, independently of its filename or header.
#[cfg(any(target_os = "linux", test))]
pub(crate) struct AppImageTarget {
    path: PathBuf,
    metadata: fs::Metadata,
}

#[cfg(any(target_os = "linux", test))]
impl AppImageTarget {
    fn open(path: PathBuf) -> std::io::Result<Self> {
        let mut options = File::options();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let mut file = options.open(&path)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        let mut header = [0; 11];
        file.read_exact(&mut header)?;
        if !has_appimage_header(&header) {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        Ok(Self { path, metadata })
    }

    fn restart_command(
        &self,
        env: Vec<(OsString, OsString)>,
    ) -> std::io::Result<std::process::Command> {
        self.check()?;
        // A torrent, deep link or login launch flag belongs to the original
        // invocation. Replaying it can import the download twice or hide the UI.
        let mut command = std::process::Command::new(&self.path);
        command.env_clear().envs(env);
        Ok(command)
    }

    fn check(&self) -> std::io::Result<fs::Metadata> {
        let current = fs::symlink_metadata(&self.path)?;
        #[cfg(unix)]
        let same_file = {
            use std::os::unix::fs::MetadataExt;
            self.metadata.dev() == current.dev() && self.metadata.ino() == current.ino()
        };
        #[cfg(not(unix))]
        let same_file = true;
        if !current.is_file()
            || !same_file
            || self.metadata.len() != current.len()
            || self.metadata.modified()? != current.modified()?
        {
            return Err(std::io::Error::other("AppImage changed since launch"));
        }
        Ok(current)
    }
}

#[cfg(any(target_os = "linux", test))]
fn replace_appimage_file(target: &AppImageTarget, bytes: &[u8]) -> std::io::Result<AppImageTarget> {
    let path = &target.path;
    if !has_appimage_header(bytes) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "Invalid AppImage header",
        ));
    }
    let parent = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    let mut staged = tempfile::NamedTempFile::new_in(parent)?;
    staged.write_all(bytes)?;
    #[allow(unused_mut)]
    let mut permissions = target.check()?.permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // The runtime must read its own image. Never transfer special bits or
        // allow other users to modify the replacement before restart.
        permissions.set_mode((permissions.mode() & 0o755) | 0o500);
    }
    staged.as_file().set_permissions(permissions)?;
    staged.as_file().sync_all()?;
    let replacement = AppImageTarget {
        path: path.clone(),
        metadata: staged.as_file().metadata()?,
    };
    // Recheck after the potentially slow write and fsync.
    target.check()?;
    staged.persist(path).map_err(|error| error.error)?;
    #[cfg(unix)]
    if let Err(error) = File::open(parent).and_then(|dir| dir.sync_all()) {
        log::warn!("Could not fsync AppImage parent directory after update: {error}");
    }
    Ok(replacement)
}

#[cfg(any(target_os = "linux", test))]
fn has_appimage_header(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x7fELF") && bytes.get(8..11) == Some(b"AI\x02")
}

#[cfg(any(target_os = "linux", test))]
fn is_exe_inside_appdir(appdir: Option<&OsStr>, exe: &Path) -> bool {
    let Some(raw) = appdir.filter(|value| !value.is_empty()) else {
        return false;
    };
    let Ok(canonical) = fs::canonicalize(raw) else {
        return false;
    };
    if canonical.parent().is_none() || !canonical.join("AppRun").is_file() {
        return false;
    }
    let exe = fs::canonicalize(exe).unwrap_or_else(|_| exe.to_path_buf());
    exe.starts_with(&canonical)
}

#[cfg(target_os = "linux")]
fn is_running_inside_appdir() -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    is_exe_inside_appdir(std::env::var_os("APPDIR").as_deref(), &exe)
}

#[cfg(any(target_os = "linux", all(test, unix)))]
fn sanitize_appimage_restart_env(
    vars: impl IntoIterator<Item = (OsString, OsString)>,
    appdirs: &[&Path],
    strip_synthesized_webkit_force_shm: bool,
) -> Vec<(OsString, OsString)> {
    const ALWAYS_REMOVE: &[&str] = &["APPDIR", "APPIMAGE", "ARGV0", "OWD"];
    const PATH_LIST_VARS: &[&str] = &[
        "LD_LIBRARY_PATH",
        "PATH",
        "XDG_DATA_DIRS",
        "XDG_CONFIG_DIRS",
        "GSETTINGS_SCHEMA_DIR",
        "GI_TYPELIB_PATH",
        "GIO_EXTRA_MODULES",
        "GTK_PATH",
        "GST_PLUGIN_PATH",
        "GST_PLUGIN_SYSTEM_PATH",
        "PERLLIB",
        "PYTHONPATH",
        "GCONV_PATH",
        "QT_PLUGIN_PATH",
    ];
    const SINGLE_PATH_VARS: &[&str] = &[
        "GDK_PIXBUF_MODULE_FILE",
        "GDK_PIXBUF_MODULEDIR",
        "GTK_DATA_PREFIX",
        "GTK_EXE_PREFIX",
        "GTK_IM_MODULE_FILE",
        "GIO_MODULE_DIR",
        "GST_PLUGIN_SCANNER",
        "WEBKIT_EXEC_PATH",
        "WEBKIT_INJECTED_BUNDLE_PATH",
        "PYTHONHOME",
    ];

    let inside_appdir = |candidate: &Path| {
        appdirs
            .iter()
            .any(|dir| dir.is_absolute() && dir.parent().is_some() && candidate.starts_with(dir))
    };

    let mut sanitized = Vec::new();
    for (key, value) in vars {
        let Some(name) = key.to_str() else {
            sanitized.push((key, value));
            continue;
        };
        if ALWAYS_REMOVE.contains(&name) {
            continue;
        }
        if strip_synthesized_webkit_force_shm && name == "WEBKIT_DMABUF_RENDERER_FORCE_SHM" {
            continue;
        }
        if SINGLE_PATH_VARS.contains(&name) && inside_appdir(Path::new(&value)) {
            continue;
        }
        if PATH_LIST_VARS.contains(&name) {
            use std::os::unix::ffi::OsStrExt;
            // This environment is consumed before AppRun executes. glibc also
            // splits LD_LIBRARY_PATH on ';' and treats empty entries as cwd.
            let kept = value
                .as_bytes()
                .split(|&byte| byte == b':' || (name == "LD_LIBRARY_PATH" && byte == b';'))
                .filter(|entry| !entry.is_empty())
                .map(|entry| Path::new(OsStr::from_bytes(entry)))
                .filter(|entry| !inside_appdir(entry));
            let joined = std::env::join_paths(kept).expect("path entries contain no colon");
            if !joined.is_empty() {
                sanitized.push((key, joined));
            }
            continue;
        }
        sanitized.push((key, value));
    }
    sanitized
}

#[cfg(target_os = "linux")]
pub(crate) fn restart_updated_appimage(app: &tauri::AppHandle, target: AppImageTarget) {
    let cleanup = app.clone();
    if app
        .run_on_main_thread(move || {
            let env = cleanup.env();
            let mut appdir_roots = Vec::new();
            for candidate in [std::env::var_os("APPDIR"), env.appdir]
                .into_iter()
                .flatten()
            {
                if candidate.is_empty() {
                    continue;
                }
                let raw = PathBuf::from(candidate);
                if let Ok(canonical) = fs::canonicalize(&raw) {
                    if canonical.parent().is_some()
                        && canonical != raw
                        && !appdir_roots.contains(&canonical)
                    {
                        appdir_roots.push(canonical);
                    }
                }
                if raw.is_absolute() && raw.parent().is_some() && !appdir_roots.contains(&raw) {
                    appdir_roots.push(raw);
                }
            }

            let appdir_refs: Vec<&Path> = appdir_roots.iter().map(PathBuf::as_path).collect();
            let sanitized_env = sanitize_appimage_restart_env(
                std::env::vars_os(),
                &appdir_refs,
                synthesized_webkit_force_shm(),
            );

            // Release Tauri resources (including the single-instance D-Bus lock)
            // before spawning the updated AppImage so it starts as primary.
            cleanup.cleanup_before_exit();

            if let Err(error) = target.restart_command(sanitized_env).and_then(|mut cmd| cmd.spawn()) {
                log::error!("Failed to restart updated AppImage: {error}");
                std::process::exit(1);
            }
            std::process::exit(0);
        })
        .is_err()
    {
        log::error!("Could not schedule AppImage restart on the main thread");
        app.exit(1);
    }
}

#[cfg(target_os = "linux")]
fn running_appimage() -> Option<AppImageTarget> {
    let path = PathBuf::from(std::env::var_os("APPIMAGE")?);
    if !path.is_absolute() || !is_running_inside_appdir() {
        return None;
    }
    AppImageTarget::open(path).ok()
}

#[cfg(any(target_os = "windows", test))]
fn has_pe_executable_header(bytes: &[u8]) -> bool {
    bytes.len() >= 2 && bytes.starts_with(b"MZ")
}

#[cfg(target_os = "windows")]
fn encode_windows_wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;

    value
        .as_ref()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(target_os = "windows")]
fn windows_shell_execute_error_message(code: isize) -> String {
    use windows_sys::Win32::{
        Foundation::ERROR_BAD_FORMAT,
        UI::Shell::{
            SE_ERR_ACCESSDENIED, SE_ERR_ASSOCINCOMPLETE, SE_ERR_DDEBUSY, SE_ERR_DDEFAIL,
            SE_ERR_DDETIMEOUT, SE_ERR_DLLNOTFOUND, SE_ERR_FNF, SE_ERR_NOASSOC, SE_ERR_OOM,
            SE_ERR_PNF, SE_ERR_SHARE,
        },
    };

    match u32::try_from(code) {
        Ok(0) => "the system is out of memory or resources".to_string(),
        Ok(SE_ERR_ACCESSDENIED) => {
            "access was denied or elevation was declined".to_string()
        }
        Ok(
            code @ (SE_ERR_FNF | SE_ERR_PNF | SE_ERR_OOM | ERROR_BAD_FORMAT),
        ) => std::io::Error::from_raw_os_error(code as i32).to_string(),
        Ok(SE_ERR_SHARE) => "a sharing violation occurred".to_string(),
        Ok(SE_ERR_ASSOCINCOMPLETE | SE_ERR_NOASSOC) => {
            "no application is associated with the installer".to_string()
        }
        Ok(SE_ERR_DDEBUSY | SE_ERR_DDEFAIL | SE_ERR_DDETIMEOUT) => {
            "Windows ShellExecute DDE transaction failed".to_string()
        }
        Ok(SE_ERR_DLLNOTFOUND) => "a required Windows DLL was not found".to_string(),
        _ => format!("ShellExecuteW failed with code {code}"),
    }
}

#[cfg(target_os = "windows")]
struct ComStaGuard {
    should_uninitialize: bool,
}

#[cfg(target_os = "windows")]
impl ComStaGuard {
    fn init() -> Self {
        use windows_sys::Win32::Foundation::{S_FALSE, S_OK};
        use windows_sys::Win32::System::Com::{
            CoInitializeEx, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
        };

        // SAFETY: Initializes COM in STA mode on this blocking worker thread
        // before calling ShellExecuteW, as required by Win32 Shell documentation.
        let hr = unsafe {
            CoInitializeEx(
                std::ptr::null(),
                (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
            )
        };
        Self {
            should_uninitialize: hr == S_OK || hr == S_FALSE,
        }
    }
}

#[cfg(target_os = "windows")]
impl Drop for ComStaGuard {
    fn drop(&mut self) {
        if self.should_uninitialize {
            // SAFETY: Paired with a successful CoInitializeEx on the same thread.
            unsafe {
                windows_sys::Win32::System::Com::CoUninitialize();
            }
        }
    }
}

/// Launch the verified NSIS installer without `/ARGS` (avoiding replaying
/// `--firelink-autostart`, `.torrent`, or deep-link arguments) and without
/// calling `std::process::exit(0)` so Firelink completes WAL checkpointing,
/// power cleanup, and main-thread singleton teardown via `finish_immediate_app_exit`.
#[cfg(target_os = "windows")]
fn launch_windows_nsis_installer(bytes: &[u8]) -> Result<(), String> {
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOW};

    if !has_pe_executable_header(bytes) {
        return Err("Invalid Windows installer payload.".to_string());
    }
    let mut staged = tempfile::Builder::new()
        .prefix("firelink-update-")
        .suffix(".exe")
        .tempfile_in(std::env::temp_dir())
        .map_err(|error| format!("Failed to stage the Windows update installer: {error}"))?;
    staged
        .write_all(bytes)
        .and_then(|()| staged.as_file().sync_all())
        .map_err(|error| format!("Failed to write the Windows update installer: {error}"))?;
    // Close the file handle before handing the installer path to ShellExecuteW.
    let installer_path = staged
        .into_temp_path()
        .keep()
        .map_err(|error| format!("Failed to finalize the Windows update installer: {error}"))?;

    let _com_guard = ComStaGuard::init();
    let operation = encode_windows_wide("open");
    let file = encode_windows_wide(installer_path.as_os_str());
    let parameters = encode_windows_wide("/P /UPDATE /R");
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            parameters.as_ptr(),
            std::ptr::null(),
            SW_SHOW,
        )
    };
    if (result as isize) <= 32 {
        let _ = fs::remove_file(&installer_path);
        return Err(format!(
            "Failed to launch the Windows update installer: {}",
            windows_shell_execute_error_message(result as isize)
        ));
    }
    Ok(())
}

/// Older v1.6.x updaters (v1.6.0/v1.6.1 on macOS/Linux/Windows and v1.6.2 on
/// Windows NSIS) forward the prior session's CLI arguments (`--firelink-autostart`,
/// `.torrent`, deep links) into the restarted updated binary. Detect an
/// immediate post-update restart from those versions via the timestamped SQLite
/// pre-update backup written right before replacing the binary.
pub(crate) const LEGACY_CLI_REPLAY_VERSIONS: &[&str] = &["1.6.0", "1.6.1", "1.6.2"];
pub(crate) const LEGACY_PRE_UPDATE_RESTART_WINDOW: Duration = Duration::from_secs(600);

pub(crate) fn has_recent_pre_update_backup_for_versions(
    database_dir: &Path,
    versions: &[&str],
    now: SystemTime,
    max_age: Duration,
) -> bool {
    let Ok(entries) = fs::read_dir(database_dir) else {
        return false;
    };
    entries.filter_map(Result::ok).any(|entry| {
        let Ok(file_type) = entry.file_type() else {
            return false;
        };
        if !file_type.is_file() {
            return false;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            return false;
        };
        let matches_version = versions.iter().any(|version| {
            name.starts_with(&format!("firelink.sqlite.backup-pre-update-v{version}-"))
        });
        if !matches_version {
            return false;
        }
        let Ok(meta) = entry.metadata() else {
            return false;
        };
        let Ok(modified) = meta.modified() else {
            return false;
        };
        match now.duration_since(modified) {
            Ok(age) => age <= max_age,
            Err(clock_skew) => clock_skew.duration() <= Duration::from_secs(10),
        }
    })
}

const STALE_UPDATE_INSTALLER_AGE: Duration = Duration::from_secs(60 * 60);
const STALE_PORTABLE_FAILED_STAGE_AGE: Duration = Duration::from_secs(24 * 60 * 60);

fn is_older_than(modified: SystemTime, now: SystemTime, min_age: Duration) -> bool {
    now.duration_since(modified)
        .is_ok_and(|age| age >= min_age)
}

#[cfg(any(target_os = "windows", test))]
fn cleanup_stale_staged_installers_in(temp_dir: &Path, now: SystemTime) {
    let Ok(entries) = fs::read_dir(temp_dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with("firelink-update-") || !name_str.ends_with(".exe") {
            continue;
        }
        let Ok(modified) = entry.metadata().and_then(|meta| meta.modified()) else {
            continue;
        };
        if is_older_than(modified, now, STALE_UPDATE_INSTALLER_AGE) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn cleanup_stale_portable_stages_in(portable_root: &Path, now: SystemTime) {
    let Ok(entries) = fs::read_dir(portable_root) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with(".firelink-update-stage-") {
            continue;
        }
        let path = entry.path();
        let has_failure_report = path.join("failure.txt").is_file();
        let min_age = if has_failure_report {
            STALE_PORTABLE_FAILED_STAGE_AGE
        } else {
            STALE_UPDATE_INSTALLER_AGE
        };
        let Ok(modified) = entry.metadata().and_then(|meta| meta.modified()) else {
            continue;
        };
        if !is_older_than(modified, now, min_age) {
            continue;
        }
        if has_failure_report {
            if let Ok(report) = fs::read_to_string(path.join("failure.txt")) {
                let first_line = report.lines().next().unwrap_or("").trim();
                log::warn!(
                    "Pruning stale failed portable update stage {}: {}",
                    name_str,
                    first_line
                );
            }
        }
        let _ = fs::remove_dir_all(&path);
    }
}

/// Best-effort startup cleanup for leftover Windows NSIS installers in `%TEMP%`
/// and orphaned Windows Portable `.firelink-update-stage-*` directories (e.g.
/// left behind by v1.6.0/v1.6.1 or interrupted swaps).
pub(crate) fn cleanup_stale_update_artifacts(app: &tauri::AppHandle) {
    let now = SystemTime::now();
    #[cfg(target_os = "windows")]
    cleanup_stale_staged_installers_in(&std::env::temp_dir(), now);
    if let Some(layout) = app.try_state::<crate::storage::StorageLayout>() {
        if let Some(portable_root) = layout.portable_root() {
            cleanup_stale_portable_stages_in(portable_root, now);
        }
    }
}

#[cfg(any(target_os = "windows", test))]
const PORTABLE_MANIFEST_FILENAME: &str = ".firelink-portable-manifest.json";
#[cfg(any(target_os = "windows", test))]
const MAX_PORTABLE_MANIFEST_BYTES: u64 = 512 * 1024;
#[cfg(any(target_os = "windows", test))]
const MAX_PORTABLE_ZIP_ENTRIES: usize = 2_000;
#[cfg(any(target_os = "windows", test))]
const MAX_PORTABLE_UNCOMPRESSED_BYTES: u64 = 1024 * 1024 * 1024;

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
struct PortableFile {
    path: String,
    sha256: String,
}

#[cfg(any(target_os = "windows", test))]
#[derive(Serialize, Deserialize)]
struct PortableManifest {
    version: String,
    files: Vec<PortableFile>,
}

#[cfg(any(target_os = "windows", test))]
#[derive(Serialize)]
struct PortableSwap {
    replace: Vec<PortableFile>,
    install: Vec<PortableFile>,
}

#[cfg(any(target_os = "windows", test))]
async fn prepare_portable_stage(
    stage: tempfile::TempDir,
    prepare: impl FnOnce(&Path) -> Result<PortableSwap, String> + Send + 'static,
) -> Result<(tempfile::TempDir, PortableSwap), String> {
    // A cancelled caller must not delete the directory under an active
    // extractor. Return ownership only after all files have been closed.
    tokio::task::spawn_blocking(move || {
        let swap = prepare(&stage.path().join("payload"))?;
        Ok((stage, swap))
    })
    .await
    .map_err(|error| format!("Portable update extraction failed: {error}"))?
}

#[cfg(any(target_os = "windows", test))]
fn portable_path_key(path: &str) -> Option<String> {
    let key = path.to_ascii_lowercase();
    let top = key.split('/').next()?;
    if top == "data" || top.starts_with(".firelink-update-") || top == PORTABLE_MANIFEST_FILENAME {
        return None;
    }
    for part in path.split('/') {
        let stem = part.split('.').next()?.trim_end().to_ascii_uppercase();
        let dos_device = matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        ) || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(stem.as_bytes()[3], b'0'..=b'9'));
        // The release payload uses ASCII names. Exclude short-name aliases and
        // any component that Win32 may normalize or resolve as a device.
        if part.is_empty()
            || part.len() > 255
            || part.ends_with(['.', ' '])
            || dos_device
            || !part.bytes().all(|byte| {
                (b' '..=b'~').contains(&byte)
                    && !matches!(
                        byte,
                        b'<' | b'>' | b':' | b'"' | b'\\' | b'|' | b'?' | b'*' | b'~'
                    )
            })
        {
            return None;
        }
    }
    Some(key)
}

/// ZipArchive allocates an index from the directory count and coalesces
/// duplicate names. Check the raw inventory first on the same open file.
pub(crate) fn open_update_zip(
    mut file: File,
    entries: std::ops::RangeInclusive<usize>,
    max_uncompressed: u64,
) -> std::io::Result<zip::ZipArchive<File>> {
    let invalid = |message| std::io::Error::new(std::io::ErrorKind::InvalidData, message);
    let mut directory = zip::unstable::read::ZipIterable::try_new(&mut file, Default::default())?;
    let count = directory.len();
    if !entries.contains(&count) {
        return Err(invalid("Invalid update ZIP entry count"));
    }
    let mut remaining = max_uncompressed;
    for entry in directory.files()? {
        let entry = entry?;
        if entry.is_dir() && entry.size() != 0 {
            return Err(invalid("Unexpected content in update ZIP directory"));
        }
        remaining = remaining
            .checked_sub(entry.size())
            .ok_or_else(|| invalid("Update ZIP exceeds the extracted size limit"))?;
    }
    let mut archive = zip::ZipArchive::new(file)?;
    if archive.len() != count {
        return Err(invalid("Duplicate or inconsistent update ZIP entries"));
    }
    archive.validate_header_consistency()?;
    Ok(archive)
}

#[cfg(any(target_os = "windows", test))]
fn extract_portable_zip_safely(
    file: File,
    extract_dir: &Path,
    version: &str,
) -> Result<Vec<PortableFile>, String> {
    if file.metadata().map_err(|error| error.to_string())?.len() > MAX_UPDATE_BYTES {
        return Err("Portable update ZIP exceeds its size limit.".to_string());
    }
    let mut archive = open_update_zip(
        file,
        1..=MAX_PORTABLE_ZIP_ENTRIES,
        MAX_PORTABLE_UNCOMPRESSED_BYTES,
    )
    .map_err(|error| format!("Invalid portable update ZIP archive: {error}"))?;

    fs::create_dir(extract_dir)
        .map_err(|error| format!("Failed to create portable staging directory: {error}"))?;
    let mut total_uncompressed = 0;
    let mut entries = BTreeSet::new();
    let mut directories = BTreeMap::new();
    let mut files = BTreeMap::new();
    let mut supplied_manifest = None;

    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("Failed reading portable update entry: {error}"))?;
        if entry.is_symlink() || entry.enclosed_name().is_none() {
            return Err("Portable update archive contains an unsafe entry.".to_string());
        }
        let is_dir = entry.is_dir();
        let raw_name = entry
            .name()
            .map_err(|error| format!("Invalid portable archive entry name: {error}"))?
            .into_owned();
        if entry.name_raw() != raw_name.as_bytes() {
            return Err("Portable update archive contains conflicting entry names.".to_string());
        }
        let name = raw_name
            .strip_suffix('/')
            .filter(|_| is_dir)
            .unwrap_or(&raw_name);
        let key = if name == PORTABLE_MANIFEST_FILENAME && !is_dir {
            name.to_string()
        } else {
            portable_path_key(name)
                .ok_or_else(|| format!("Unsafe or reserved portable archive path: {name}"))?
        };
        if !entries.insert(key.clone()) {
            return Err(format!("Duplicate portable archive entry: {name}"));
        }
        if key == PORTABLE_MANIFEST_FILENAME {
            let mut bytes = Vec::new();
            (&mut entry)
                .take(MAX_PORTABLE_MANIFEST_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|error| format!("Failed to read portable archive manifest: {error}"))?;
            if bytes.len() as u64 > MAX_PORTABLE_MANIFEST_BYTES
                || bytes.len() as u64 != entry.size()
            {
                return Err("Invalid portable archive manifest size.".to_string());
            }
            total_uncompressed += bytes.len() as u64;
            if total_uncompressed > MAX_PORTABLE_UNCOMPRESSED_BYTES {
                return Err(
                    "Portable update archive exceeds the maximum extracted size.".to_string(),
                );
            }
            supplied_manifest = Some(
                serde_json::from_slice::<PortableManifest>(&bytes)
                    .map_err(|error| format!("Invalid portable archive manifest: {error}"))?,
            );
            continue;
        }

        // Use a single spelling for directories, including parents implicit in
        // a file entry, so validation has the same semantics on each host.
        let path = Path::new(name);
        for parent in path.ancestors().skip(if is_dir { 0 } else { 1 }) {
            if parent.as_os_str().is_empty() {
                break;
            }
            let name = parent.to_str().expect("validated ASCII path");
            let key = name.to_ascii_lowercase();
            if files.contains_key(&key)
                || directories
                    .insert(key, name.to_string())
                    .is_some_and(|existing| existing != name)
            {
                return Err(format!(
                    "Inconsistent portable archive directory spelling: {name}"
                ));
            }
            fs::create_dir_all(extract_dir.join(parent))
                .map_err(|error| format!("Failed creating portable update directory: {error}"))?;
        }
        if is_dir {
            continue;
        }
        if directories.contains_key(&key) {
            return Err(format!(
                "Portable archive path is both a file and a directory: {name}"
            ));
        }
        let mut out = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(extract_dir.join(path))
            .map_err(|error| format!("Failed creating portable update file: {error}"))?;
        let mut hash = Sha256::new();
        let mut buffer = [0u8; 64 * 1024];
        let mut remaining = entry.size();
        loop {
            let count = entry
                .read(&mut buffer)
                .map_err(|error| format!("Failed extracting portable update file: {error}"))?;
            if count == 0 {
                break;
            }
            remaining = remaining
                .checked_sub(count as u64)
                .ok_or("Portable update file exceeds its declared size.")?;
            total_uncompressed += count as u64;
            if total_uncompressed > MAX_PORTABLE_UNCOMPRESSED_BYTES {
                return Err(
                    "Portable update archive exceeds the maximum extracted size.".to_string(),
                );
            }
            hash.update(&buffer[..count]);
            out.write_all(&buffer[..count])
                .map_err(|error| format!("Failed writing portable update file: {error}"))?;
        }
        if remaining != 0 {
            return Err("Truncated portable update file.".to_string());
        }
        out.sync_all()
            .map_err(|error| format!("Failed flushing portable update file: {error}"))?;
        let sha256 = sha256_hex(hash);
        files.insert(
            key,
            PortableFile {
                path: name.to_string(),
                sha256,
            },
        );
    }

    if !files.contains_key("firelink.exe") || !files.contains_key(crate::storage::PORTABLE_MARKER) {
        return Err(
            "Portable update archive is missing required Firelink executable or portable marker."
                .to_string(),
        );
    }
    let files: Vec<_> = files.into_values().collect();
    if let Some(mut manifest) = supplied_manifest {
        manifest
            .files
            .sort_unstable_by_key(|file| file.path.to_ascii_lowercase());
        if manifest.version != version || manifest.files != files {
            return Err(
                "Portable archive manifest does not match its version or contents.".to_string(),
            );
        }
    }
    Ok(files)
}

#[cfg(any(target_os = "windows", test))]
fn verify_and_extract_portable_zip(
    mut zip: File,
    sha256: &str,
    payload: &Path,
    version: &str,
) -> Result<Vec<PortableFile>, String> {
    zip.seek(SeekFrom::Start(0))
        .map_err(|error| error.to_string())?;
    verify_update_file(&mut zip, sha256)?;
    zip.seek(SeekFrom::Start(0))
        .map_err(|error| error.to_string())?;
    extract_portable_zip_safely(zip, payload, version)
}

#[cfg(any(target_os = "windows", test))]
fn is_portable_reparse_point(metadata: &fs::Metadata) -> bool {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(target_os = "windows"))]
    metadata.file_type().is_symlink()
}

#[cfg(any(target_os = "windows", test))]
fn portable_existing_file(root: &Path, relative: &str) -> Result<Option<File>, String> {
    let relative = Path::new(relative);
    for component in relative
        .ancestors()
        .filter(|part| !part.as_os_str().is_empty())
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        let path = root.join(component);
        match fs::symlink_metadata(&path) {
            Ok(metadata) if !is_portable_reparse_point(&metadata) => {
                if component == relative && metadata.is_file() {
                    return File::open(path)
                        .map(Some)
                        .map_err(|error| error.to_string());
                }
                if component != relative && metadata.is_dir() {
                    continue;
                }
                return Err(format!(
                    "Portable update path has an unexpected type: {}",
                    path.display()
                ));
            }
            Ok(_) => {
                return Err(format!(
                    "Portable update path is a link: {}",
                    path.display()
                ))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(None)
}

#[cfg(any(target_os = "windows", test))]
fn read_existing_portable_manifest(
    root: &Path,
    version: &str,
) -> Result<Vec<PortableFile>, String> {
    let Some(file) = portable_existing_file(root, PORTABLE_MANIFEST_FILENAME)? else {
        return Ok(Vec::new());
    };
    let mut bytes = Vec::new();
    file.take(MAX_PORTABLE_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Could not read the installed portable manifest: {error}"))?;
    let manifest = (bytes.len() as u64 <= MAX_PORTABLE_MANIFEST_BYTES)
        .then(|| serde_json::from_slice::<PortableManifest>(&bytes).ok())
        .flatten();
    Ok(manifest
        .filter(|manifest| manifest.version == version)
        .map_or_else(Vec::new, |manifest| manifest.files))
}

#[cfg(any(target_os = "windows", test))]
fn prepare_portable_swap(
    root: &Path,
    payload: &Path,
    original_exe: &Path,
    old_version: &str,
    version: &str,
    files: Vec<PortableFile>,
) -> Result<PortableSwap, String> {
    let original_exe = original_exe
        .strip_prefix(root)
        .ok()
        .and_then(Path::to_str)
        .ok_or_else(|| "The running executable is outside the portable directory.".to_string())?;
    let exe_key = portable_path_key(original_exe)
        .ok_or_else(|| "The running executable has an unsupported name.".to_string())?;
    let mut owned = BTreeMap::new();
    for file in read_existing_portable_manifest(root, old_version)? {
        if let Some(key) = portable_path_key(&file.path) {
            owned.insert(key, file);
        }
    }

    let mut replace = Vec::new();
    let incoming: BTreeMap<_, _> = files
        .iter()
        .map(|file| (file.path.to_ascii_lowercase(), file))
        .collect();
    for path in incoming
        .keys()
        .map(String::as_str)
        .chain(owned.keys().map(String::as_str))
        .chain([exe_key.as_str(), PORTABLE_MANIFEST_FILENAME])
        .collect::<BTreeSet<_>>()
    {
        let old_file = owned.get(path);
        let new_file = incoming.get(path);
        let relative = if path == exe_key {
            original_exe
        } else {
            old_file
                .or(new_file.copied())
                .map_or(path, |file| &file.path)
        };
        let retired = new_file.is_none() && path != exe_key && path != PORTABLE_MANIFEST_FILENAME;
        let existing = match portable_existing_file(root, relative) {
            Err(_) if retired => continue,
            result => result?,
        };
        let Some(file) = existing else {
            continue;
        };
        if retired
            && file
                .metadata()
                .is_ok_and(|metadata| metadata.len() > MAX_PORTABLE_UNCOMPRESSED_BYTES)
        {
            continue;
        }
        let sha256 = hash_update_file(file, MAX_PORTABLE_UNCOMPRESSED_BYTES)?;
        let known = old_file.is_some_and(|file| file.sha256 == sha256)
            || path == exe_key
            || path == PORTABLE_MANIFEST_FILENAME
            || path == crate::storage::PORTABLE_MARKER;
        match new_file {
            Some(file) if file.sha256 == sha256 => {}
            Some(_) if !known => {
                return Err(format!(
                    "Portable update would overwrite an unrecognized file: {relative}"
                ))
            }
            _ if !known => continue,
            _ => {}
        }
        replace.push(PortableFile {
            path: relative.to_string(),
            sha256,
        });
    }

    let manifest = PortableManifest {
        version: version.to_string(),
        files,
    };
    let encoded = serde_json::to_vec_pretty(&manifest)
        .map_err(|error| format!("Failed to serialize portable manifest: {error}"))?;
    if encoded.len() as u64 > MAX_PORTABLE_MANIFEST_BYTES {
        return Err("Portable update manifest exceeds its size limit.".to_string());
    }
    let mut file = File::create(payload.join(PORTABLE_MANIFEST_FILENAME))
        .map_err(|error| format!("Failed to write portable manifest: {error}"))?;
    file.write_all(&encoded)
        .and_then(|()| file.sync_all())
        .map_err(|error| format!("Failed to flush portable manifest: {error}"))?;
    let mut install = manifest.files;
    install.push(PortableFile {
        path: PORTABLE_MANIFEST_FILENAME.to_string(),
        sha256: sha256_hex(Sha256::new_with_prefix(encoded)),
    });
    Ok(PortableSwap { replace, install })
}

#[cfg(target_os = "windows")]
fn spawn_portable_swap_helper(
    install_dir: &Path,
    stage_dir: &Path,
    payload_dir: &Path,
    original_exe: &Path,
    swap: PortableSwap,
) -> Result<(), String> {
    launch_portable_swap_helper(
        install_dir,
        stage_dir,
        payload_dir,
        original_exe,
        swap,
        std::process::id(),
    )
    .map(drop)
}

#[cfg(target_os = "windows")]
fn launch_portable_swap_helper(
    install_dir: &Path,
    stage_dir: &Path,
    payload_dir: &Path,
    original_exe: &Path,
    swap: PortableSwap,
    parent_pid: u32,
) -> Result<std::process::Child, String> {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let system_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| "Could not locate Windows PowerShell.".to_string())?;
    let powershell = system_root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let plan_path = stage_dir.join("plan.json");
    let ready = stage_dir.join("ready");
    let script_path = stage_dir.join("apply-portable-update.ps1");
    let plan = serde_json::json!({
        "parentPid": parent_pid,
        "installDir": install_dir,
        "stageDir": stage_dir,
        "payloadDir": payload_dir,
        "originalExe": original_exe,
        "swap": swap,
    });
    fs::write(
        &plan_path,
        serde_json::to_vec(&plan).map_err(|error| error.to_string())?,
    )
    .map_err(|error| format!("Failed to write portable update plan: {error}"))?;
    let mut script = b"\xef\xbb\xbf".to_vec();
    script.extend_from_slice(include_bytes!("portable_swap.ps1"));
    fs::write(&script_path, script)
        .map_err(|error| format!("Failed to write portable update script: {error}"))?;

    let mut child = std::process::Command::new(powershell)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(&script_path)
        .arg(&plan_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|error| format!("Failed to launch portable update helper: {error}"))?;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if child
            .try_wait()
            .map_err(|error| error.to_string())?
            .is_some()
        {
            return Err(
                "Portable update helper exited before acknowledging the update.".to_string(),
            );
        }
        if ready.is_file() {
            return Ok(child);
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Portable update helper did not acknowledge the update.".to_string());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[tauri::command]
pub async fn install_app_update(
    caller: tauri::WebviewWindow,
    app_handle: tauri::AppHandle,
    on_progress: UpdateProgress,
    version: String,
    proxy: Option<String>,
) -> Result<(), String> {
    crate::properties_window::ensure_main_window(&caller)?;
    let proxy = crate::network::effective_proxy_for_url(
        &app_handle,
        proxy,
        "https://github.com/nimbold/Firelink/releases/latest",
    )
    .await;
    let capability = detect_install_capability(&app_handle);
    match capability {
        UpdateInstallCapability::SelfUpdate => {
            let state = app_handle.state::<PendingAppUpdateState>();
            let operation = InstallInProgressGuard::try_acquire_self_update(&state)?;
            let current = &app_handle.package_info().version;
            let expected = newer_stable_version(&version, current)?;
            let (update, _) = load_update(&app_handle, proxy.as_deref()).await?;
            let update = update.ok_or_else(|| {
                "No update is currently available. Check again for updates.".to_string()
            })?;
            validate_update_target(&update, current)?;
            if update.version != expected.to_string() {
                return Err("The available version changed. Check again for updates.".to_string());
            }

            let mut bytes = Vec::new();
            let mut progress = update_progress(&on_progress);
            let proxy_bypass = crate::network::load_proxy_bypass(&app_handle).await;
            let client =
                update_http_client(proxy.as_deref(), &proxy_bypass, Duration::from_secs(30 * 60))?;
            download_release_bytes(
                &client,
                update.download_url.as_str(),
                MAX_UPDATE_BYTES,
                |chunk, received, total| {
                    bytes
                        .try_reserve(chunk.len())
                        .map_err(|_| "Could not allocate memory for the update.".to_string())?;
                    bytes.extend_from_slice(chunk);
                    progress(received, total);
                    Ok(())
                },
            )
            .await?;
            drop(progress);
            let _ = on_progress.send(AppUpdateProgressEvent::Verifying);
            let (update, bytes) = tokio::task::spawn_blocking(move || {
                update
                    .verify(&bytes)
                    .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;
                Ok::<_, String>((update, bytes))
            })
            .await
            .map_err(|error| format!("Update verification task failed: {error}"))??;

            let (result, completion) = tokio::sync::oneshot::channel();
            crate::request_app_shutdown(
                &app_handle,
                None,
                Some(UpdateAtExit {
                    progress: on_progress,
                    payload: Some(UpdateAtExitPayload::TauriUpdate(update, bytes)),
                    // Windows NSIS `/P /UPDATE /R` relaunches Firelink after
                    // the current process exits cleanly.
                    restart_after_apply: !cfg!(target_os = "windows"),
                    #[cfg(target_os = "linux")]
                    replaced_appimage: None,
                    result,
                    _operation: operation,
                }),
            );
            completion.await.map_err(|_| {
                "Firelink could not safely finish shutdown for the update.".to_string()
            })?
        }
        #[cfg(target_os = "windows")]
        UpdateInstallCapability::PortableAutoUpdate => {
            let state = app_handle.state::<PendingAppUpdateState>();
            let operation = InstallInProgressGuard::try_acquire_self_update(&state)?;
            let clean_version =
                newer_stable_version(&version, &app_handle.package_info().version)?.to_string();
            let exe_path = std::env::current_exe()
                .map_err(|error| format!("Failed to locate Firelink executable: {error}"))?;
            let install_dir = exe_path
                .parent()
                .ok_or_else(|| "Failed to locate Firelink portable folder.".to_string())?
                .to_path_buf();
            let file_name = release_asset_filename_for_package(
                &clean_version,
                UpdatePackageKind::WindowsPortableZip,
            );
            let stage_temp = tempfile::Builder::new()
                .prefix(".firelink-update-stage-")
                .tempdir_in(&install_dir)
                .map_err(|error| format!("Failed to create portable staging folder: {error}"))?;
            let zip_path = stage_temp.path().join(&file_name);
            let (sha256, zip) = download_verified_release_asset(
                &app_handle,
                &clean_version,
                &file_name,
                &zip_path,
                &on_progress,
                proxy.as_deref(),
            )
            .await?;

            let install_dir_for_extract = install_dir.clone();
            let old_version = app_handle.package_info().version.to_string();
            let original_exe = exe_path.clone();
            let (stage_temp, swap) = prepare_portable_stage(stage_temp, move |payload| {
                let files = verify_and_extract_portable_zip(zip, &sha256, payload, &clean_version)?;
                prepare_portable_swap(
                    &install_dir_for_extract,
                    payload,
                    &original_exe,
                    &old_version,
                    &clean_version,
                    files,
                )
            })
            .await?;

            let _ = fs::remove_file(zip_path);
            let payload_dir = stage_temp.path().join("payload");
            let stage_dir = PortableStageDir::new(stage_temp.keep());
            let (result, completion) = tokio::sync::oneshot::channel();
            crate::request_app_shutdown(
                &app_handle,
                None,
                Some(UpdateAtExit {
                    progress: on_progress,
                    payload: Some(UpdateAtExitPayload::WindowsPortable {
                        install_dir,
                        stage_dir,
                        payload_dir,
                        original_exe: exe_path,
                        swap,
                    }),
                    restart_after_apply: false,
                    result,
                    _operation: operation,
                }),
            );
            completion.await.map_err(|_| {
                "Firelink could not safely finish shutdown for the update.".to_string()
            })?
        }
        _ => Err("In-app update installation is not supported for this installation.".to_string()),
    }
}

#[tauri::command]
pub async fn download_package_update(
    caller: tauri::WebviewWindow,
    app_handle: tauri::AppHandle,
    on_progress: UpdateProgress,
    version: String,
    proxy: Option<String>,
) -> Result<DownloadedUpdatePackage, String> {
    crate::properties_window::ensure_main_window(&caller)?;
    let proxy = crate::network::effective_proxy_for_url(
        &app_handle,
        proxy,
        "https://github.com/nimbold/Firelink/releases/latest",
    )
    .await;

    let UpdateInstallCapability::PackageDownload { package_kind } =
        detect_install_capability(&app_handle)
    else {
        return Err(
            "Background package download is not applicable for this installation.".to_string(),
        );
    };

    let state = app_handle.state::<PendingAppUpdateState>();
    let _in_progress_guard = InstallInProgressGuard::try_acquire(&state.in_progress)?;

    let clean_version =
        newer_stable_version(&version, &app_handle.package_info().version)?.to_string();
    let file_name = release_asset_filename_for_package(&clean_version, package_kind);

    let dest_dir = app_handle
        .path()
        .download_dir()
        .or_else(|_| {
            app_handle
                .path()
                .app_cache_dir()
                .map(|dir| dir.join("updates"))
        })
        .map_err(|error| format!("Failed to locate download folder: {error}"))?;
    fs::create_dir_all(&dest_dir)
        .map_err(|error| format!("Failed to prepare the update download folder: {error}"))?;
    let download = tempfile::Builder::new()
        .prefix("Firelink-update-")
        .tempdir_in(dest_dir)
        .map_err(|error| format!("Failed to create an update download folder: {error}"))?;
    let path = download.path().join(&file_name);
    let (sha256, _) = download_verified_release_asset(
        &app_handle,
        &clean_version,
        &file_name,
        &path,
        &on_progress,
        proxy.as_deref(),
    )
    .await?;
    let path = download.keep().join(&file_name);
    *state
        .downloaded_package
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(VerifiedPackage {
        path,
        version: clean_version.clone(),
        sha256,
        package_kind,
    });

    Ok(DownloadedUpdatePackage {
        version: clean_version,
        file_name,
        package_kind,
    })
}

#[tauri::command]
pub async fn open_downloaded_update_package(
    caller: tauri::WebviewWindow,
    app_handle: tauri::AppHandle,
    version: String,
    reveal_only: bool,
) -> Result<(), String> {
    crate::properties_window::ensure_main_window(&caller)?;

    let state = app_handle.state::<PendingAppUpdateState>();
    let _operation = InstallInProgressGuard::try_acquire(&state.in_progress)?;
    let (path, expected, package_kind) = {
        let package = state
            .downloaded_package
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let package = package
            .as_ref()
            .filter(|package| package.version == version)
            .ok_or_else(|| {
                "No verified package for this version has been downloaded.".to_string()
            })?;
        (
            package.path.clone(),
            package.sha256.clone(),
            package.package_kind,
        )
    };
    let app_for_backup = app_handle.clone();
    let path = tokio::task::spawn_blocking(move || {
        verify_saved_package(&path, &expected)?;
        if !reveal_only
            && matches!(
                package_kind,
                UpdatePackageKind::LinuxDeb | UpdatePackageKind::LinuxRpm
            )
        {
            let db = app_for_backup.state::<crate::db::DbState>();
            db.create_pre_update_backup(&app_for_backup.package_info().version.to_string())
                .map_err(|error| {
                    format!("Could not back up the database before opening the update package: {error}")
                })?;
        }
        Ok::<_, String>(path)
    })
    .await
    .map_err(|error| format!("Update package check failed: {error}"))??;

    if reveal_only {
        app_handle
            .opener()
            .reveal_item_in_dir(&path)
            .map_err(|error| format!("Could not reveal update package: {error}"))
    } else {
        app_handle
            .opener()
            .open_path(path.to_string_lossy(), None::<&str>)
            .map_err(|error| format!("Could not open update package: {error}"))
    }
}

fn verify_saved_package(path: &Path, expected: &str) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| format!("Downloaded update package is unavailable: {error}"))?;
    if !metadata.is_file() || metadata.len() > MAX_UPDATE_BYTES {
        return Err("Downloaded update package has been replaced.".to_string());
    }
    let file = File::open(path)
        .map_err(|error| format!("Failed to open the downloaded update package: {error}"))?;
    verify_update_file(file, expected)
}

fn verify_update_file(file: impl Read, expected: &str) -> Result<(), String> {
    if hash_update_file(file, MAX_UPDATE_BYTES)? != expected {
        return Err("Downloaded update package has changed. Download it again.".to_string());
    }
    Ok(())
}

fn hash_update_file(file: impl Read, limit: u64) -> Result<String, String> {
    let mut hash = Sha256::new();
    let mut reader = file.take(limit + 1);
    let mut buffer = [0; 64 * 1024];
    let mut total = 0;
    loop {
        let count = reader
            .read(&mut buffer)
            .map_err(|error| format!("Failed to read the downloaded update package: {error}"))?;
        if count == 0 {
            break;
        }
        total += count as u64;
        hash.update(&buffer[..count]);
    }
    if total > limit {
        return Err("Update file exceeds its size limit.".to_string());
    }
    Ok(sha256_hex(hash))
}

pub(crate) fn sha256_hex(hash: Sha256) -> String {
    hash.finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_updater_pubkey_requires_valid_minisign_ed25519_format() {
        assert!(!is_valid_updater_pubkey(""));
        assert!(!is_valid_updater_pubkey("   "));
        assert!(!is_valid_updater_pubkey("not!valid!base64"));
        assert!(!is_valid_updater_pubkey(
            "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduCg=="
        ));

        let mut payload = vec![0u8; 42];
        payload[..2].copy_from_slice(b"Ed");
        let payload_b64 = base64::engine::general_purpose::STANDARD.encode(&payload);
        let pubkey_text = format!("untrusted comment: minisign public key\n{payload_b64}\n");
        let pubkey_b64 = base64::engine::general_purpose::STANDARD.encode(pubkey_text.as_bytes());
        assert!(is_valid_updater_pubkey(&pubkey_b64));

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
            UpdateInstallCapability::PackageDownload {
                package_kind: UpdatePackageKind::MacOsDmg
            }
        );

        let temp_dir = tempfile::tempdir().expect("tempdir");
        let exe_path = temp_dir.path().join("Firelink.app/Contents/MacOS/firelink");
        fs::create_dir_all(exe_path.parent().expect("parent")).expect("mkdir");
        assert_eq!(
            detect_macos_capability_with_ro_check(Some(&exe_path), |_| false),
            UpdateInstallCapability::SelfUpdate
        );
        assert_eq!(
            detect_macos_capability_with_ro_check(Some(&exe_path), |_| true),
            UpdateInstallCapability::PackageDownload {
                package_kind: UpdatePackageKind::MacOsDmg
            }
        );
    }

    #[test]
    fn windows_capability_keeps_portable_installs_out_of_the_nsis_updater() {
        let temp_dir = tempfile::tempdir().expect("tempdir");
        let exe_path = temp_dir.path().join("firelink.exe");

        assert_eq!(
            detect_windows_capability_with_writable_check(true, Some(&exe_path), |_| true),
            UpdateInstallCapability::PortableAutoUpdate
        );
        assert_eq!(
            detect_windows_capability_with_writable_check(true, Some(&exe_path), |_| false),
            UpdateInstallCapability::PackageDownload {
                package_kind: UpdatePackageKind::WindowsPortableZip
            }
        );

        assert_eq!(
            detect_windows_capability_for_portable(false, Some(&exe_path)),
            UpdateInstallCapability::SelfUpdate
        );

        fs::write(
            temp_dir.path().join(crate::storage::PORTABLE_MARKER),
            b"portable",
        )
        .expect("write marker");
        assert_eq!(
            detect_windows_capability_for_portable(false, Some(&exe_path)),
            UpdateInstallCapability::PortableAutoUpdate
        );
    }

    #[test]
    fn linux_capability_distinguishes_appimage_from_deb_rpm_packages() {
        assert_eq!(
            detect_linux_capability_for_appimage(None, false, Some(UpdatePackageKind::LinuxDeb)),
            UpdateInstallCapability::PackageDownload {
                package_kind: UpdatePackageKind::LinuxDeb
            }
        );
        assert_eq!(
            detect_linux_capability_for_appimage(None, false, None),
            UpdateInstallCapability::ManualOnly {
                reason: UpdateManualReason::LinuxSystemPackage
            }
        );
        assert_eq!(
            detect_linux_capability_for_appimage(None, true, Some(UpdatePackageKind::LinuxDeb)),
            UpdateInstallCapability::ManualOnly {
                reason: UpdateManualReason::ReadOnlyInstallLocation
            }
        );

        let temp_dir = tempfile::tempdir().expect("tempdir");
        let appimage = temp_dir.path().join("Firelink.AppImage");
        fs::write(&appimage, b"appimage").expect("write appimage");
        assert_eq!(
            detect_linux_capability_for_appimage(
                Some(appimage.as_os_str()),
                true,
                Some(UpdatePackageKind::LinuxDeb),
            ),
            UpdateInstallCapability::SelfUpdate
        );

        assert_eq!(
            parse_linux_os_release_package_kind("ID=ubuntu\nID_LIKE=debian\n"),
            Some(UpdatePackageKind::LinuxDeb)
        );
        assert_eq!(
            parse_linux_os_release_package_kind("ID=fedora\n"),
            Some(UpdatePackageKind::LinuxRpm)
        );
        assert!(is_dpkg_status_installed("install ok installed"));
        assert!(is_dpkg_status_installed("hold ok installed\n"));
        assert!(!is_dpkg_status_installed("deinstall ok config-files\n"));
        assert!(!is_dpkg_status_installed("install ok unpacked\n"));
        assert!(!is_dpkg_status_installed(""));
    }

    #[test]
    fn verifies_tauri_signer_output_and_rejects_replay_and_changed_checksums() {
        // Generated with the repository's Tauri CLI and a disposable key.
        let key = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDE2QjZGNTkyMjEzQjNERUIKUldUclBUc2hrdlcyRm0wekFzQ0IrTHJMUWxBTy9YTXNUNG5EUUk0UXh1MkQ5dXpVTUM1VDZwemsK";
        let signature = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUclBUc2hrdlcyRmliZHJDMGkzZkdWU2JxbG1CVmJhOUxxViswZlNoUHVJdllFdUhqdS9lQWRKOTBFZTVuTmRWY1hnRDJjZDIreWh2T3MvdHBIZ0FxOFBKUEFJSmk4Y1FRPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2NTY0MjIxCWZpbGU6U0hBMjU2U1VNUwl2ZXJzaW9uOjEuNi4wCnJUSXRnNVJGbUp3UVF3ZGhZbWduM3dTWHZIQTZhNVZNZm1MVSsrcnMwSmVWbllKNTRMZXBLYU13SnphQndxZ3Rid05oTGxXRFRnbjdYOW9KdlQ0aEN3PT0K";
        let name = "Firelink_1.6.0_Linux-x64.deb";
        let checksum = "0".repeat(64);
        let sums = format!("{checksum}  ./{name}\n");
        let verified = verify_signed_sha256sums(sums.as_bytes(), signature, key, "1.6.0").unwrap();
        assert_eq!(verified.get(name), Some(&checksum));
        assert!(verify_signed_sha256sums(sums.as_bytes(), signature, key, "1.7.0").is_err());
        assert!(verify_signed_sha256sums(b"modified", signature, key, "1.6.0").is_err());
    }

    #[test]
    fn version_gate_rejects_stale_prerelease_and_noncanonical_requests() {
        let current = semver::Version::new(1, 5, 3);
        for version in [
            "1.5.2",
            "1.5.3",
            "1.6.0-beta.1",
            "1.6.0+abc",
            "v1.6.0",
            "../1.6.0",
        ] {
            assert!(
                newer_stable_version(version, &current).is_err(),
                "{version}"
            );
        }
        assert_eq!(
            newer_stable_version("1.6.0", &current).unwrap(),
            semver::Version::new(1, 6, 0)
        );
    }

    #[test]
    fn package_reopen_requires_the_original_verified_bytes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("Firelink.deb");
        fs::write(&path, b"verified").unwrap();
        let mut hash = Sha256::new();
        hash.update(b"verified");
        let expected = sha256_hex(hash);
        verify_saved_package(&path, &expected).unwrap();
        fs::write(&path, b"modified").unwrap();
        assert!(verify_saved_package(&path, &expected).is_err());
        fs::remove_file(&path).unwrap();
        assert!(verify_saved_package(&path, &expected).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn appimage_replacement_drops_special_and_shared_write_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("Firelink.AppImage");
        fs::write(&path, b"\x7fELF0000AI\x02old").unwrap();
        let launch = AppImageTarget::open(path.clone()).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o3777)).unwrap();
        let updated = replace_appimage_file(&launch, b"\x7fELF0000AI\x02new").unwrap();
        assert_eq!(updated.check().unwrap().permissions().mode() & 0o7777, 0o755);
        fs::write(&path, b"\x7fELF0000AI\x02modified").unwrap();
        assert!(updated.restart_command(Vec::new()).is_err());
    }

    #[test]
    fn appimage_replacement_preserves_the_previous_image_on_rejection() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("Firelink.AppImage");
        let original = b"\x7fELF0000AI\x02old";
        let replacement = b"\x7fELF0000AI\x02new";
        fs::write(&path, original).unwrap();
        let launch = AppImageTarget::open(path.clone()).unwrap();
        assert!(replace_appimage_file(&launch, b"bad payload").is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        let updated = replace_appimage_file(&launch, replacement).unwrap();
        let command = updated.restart_command(vec![("LANG".into(), "en_US".into())]).unwrap();
        assert_eq!(command.get_program(), path.as_os_str());
        assert_eq!(command.get_args().count(), 0);
        assert_eq!(command.get_envs().count(), 1);
        assert_eq!(fs::read(&path).unwrap(), replacement);
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);

        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            // Owner-execute bit is restored even if cleared while running.
            fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
            assert!(replace_appimage_file(&launch, original).is_err());
            assert_eq!(fs::read(&path).unwrap(), replacement);
            let next = replace_appimage_file(&updated, original).unwrap();
            assert!(updated.restart_command(Vec::new()).is_err());
            assert_eq!(fs::symlink_metadata(&path).unwrap().permissions().mode() & 0o777, 0o740);

            // Reject a target swapped for a symlink instead of copying 0o777 symlink mode.
            let target = directory.path().join("target.AppImage");
            fs::write(&target, b"keep").unwrap();
            let link = directory.path().join("link.AppImage");
            symlink(&target, &link).unwrap();
            assert!(AppImageTarget::open(link).is_err());
            fs::remove_file(&path).unwrap();
            symlink(&target, &path).unwrap();
            assert!(replace_appimage_file(&next, replacement).is_err());
            assert_eq!(fs::read(&target).unwrap(), b"keep");
        }
    }

    #[test]
    fn appdir_detection_requires_non_root_dir_with_apprun() {
        let root = tempfile::tempdir().unwrap();
        let appdir = root.path().join("Firelink.AppDir");
        let exe = appdir.join("usr/bin/firelink");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, b"bin").unwrap();

        assert!(!is_exe_inside_appdir(None, &exe));
        assert!(!is_exe_inside_appdir(Some(OsStr::new("/")), &exe));
        assert!(!is_exe_inside_appdir(Some(appdir.as_os_str()), &exe));

        fs::write(appdir.join("AppRun"), b"#!/bin/sh\n").unwrap();
        assert!(is_exe_inside_appdir(Some(appdir.as_os_str()), &exe));
    }

    #[cfg(unix)]
    #[test]
    fn appimage_restart_removes_empty_and_stale_loader_search_paths() {
        let vars = [
            ("LD_LIBRARY_PATH".into(), ":/opt/lib;/old/usr/lib::/usr/lib;".into()),
            ("GI_TYPELIB_PATH".into(), "/opt/with;semicolon:/old/lib".into()),
        ];
        let clean: HashMap<_, _> = sanitize_appimage_restart_env(vars, &[Path::new("/old")], false)
            .into_iter()
            .collect();
        assert_eq!(clean[OsStr::new("LD_LIBRARY_PATH")], "/opt/lib:/usr/lib");
        assert_eq!(clean[OsStr::new("GI_TYPELIB_PATH")], "/opt/with;semicolon");
    }

    #[cfg(unix)]
    #[test]
    fn appimage_restart_env_strips_only_synthesized_webkit_force_shm() {
        let vars: Vec<(OsString, OsString)> = vec![
            ("WEBKIT_DMABUF_RENDERER_FORCE_SHM".into(), "1".into()),
            ("HOME".into(), "/home/user".into()),
        ];
        let stripped: HashMap<String, OsString> =
            sanitize_appimage_restart_env(vars.clone(), &[], true)
                .into_iter()
                .map(|(k, v)| (k.to_string_lossy().into_owned(), v))
                .collect();
        assert!(!stripped.contains_key("WEBKIT_DMABUF_RENDERER_FORCE_SHM"));
        assert_eq!(
            stripped.get("HOME").map(OsString::as_os_str),
            Some(OsStr::new("/home/user"))
        );

        let preserved: HashMap<String, OsString> = sanitize_appimage_restart_env(vars, &[], false)
            .into_iter()
            .map(|(k, v)| (k.to_string_lossy().into_owned(), v))
            .collect();
        assert_eq!(
            preserved
                .get("WEBKIT_DMABUF_RENDERER_FORCE_SHM")
                .map(OsString::as_os_str),
            Some(OsStr::new("1"))
        );
    }

    #[cfg(unix)]
    #[test]
    fn appimage_restart_env_strips_old_appdir_entries_and_preserves_user_env() {
        let appdir = Path::new("/tmp/.mount_FireliOLD");
        let vars: Vec<(OsString, OsString)> = vec![
            ("APPDIR".into(), "/tmp/.mount_FireliOLD".into()),
            ("APPIMAGE".into(), "/home/user/Firelink.AppImage".into()),
            ("ARGV0".into(), "Firelink.AppImage".into()),
            ("OWD".into(), "/home/user".into()),
            ("APPIMAGE_EXTRACT_AND_RUN".into(), "1".into()),
            ("LD_LIBRARY_PATH".into(), "/tmp/.mount_FireliOLD/usr/lib:".into()),
            (
                "PATH".into(),
                std::env::join_paths([
                    "/tmp/.mount_FireliOLD/usr/bin",
                    "/tmp/.mount_FireliOLD2/usr/bin",
                    "/usr/bin",
                ])
                .unwrap(),
            ),
            (
                "XDG_DATA_DIRS".into(),
                std::env::join_paths([
                    "/tmp/.mount_FireliOLD/usr/share",
                    "/usr/local/share",
                    "/usr/share",
                ])
                .unwrap(),
            ),
            (
                "GDK_PIXBUF_MODULE_FILE".into(),
                "/tmp/.mount_FireliOLD/usr/lib/gdk-pixbuf-2.0/loaders.cache".into(),
            ),
            (
                "GI_TYPELIB_PATH".into(),
                "/tmp/.mount_FireliOLD/usr/lib/girepository-1.0".into(),
            ),
            (
                "GST_PLUGIN_SCANNER".into(),
                "/tmp/.mount_FireliOLD/usr/libexec/gst-plugin-scanner".into(),
            ),
            (
                "GIO_MODULE_DIR".into(),
                "/usr/lib/x86_64-linux-gnu/gio/modules".into(),
            ),
            ("HOME".into(), "/home/user".into()),
        ];

        // A bogus "/" entry must never strip unrelated absolute paths.
        let sanitized: HashMap<String, OsString> =
            sanitize_appimage_restart_env(vars, &[Path::new("/"), appdir], false)
                .into_iter()
                .map(|(k, v)| (k.to_string_lossy().into_owned(), v))
                .collect();

        for removed in [
            "APPDIR",
            "APPIMAGE",
            "ARGV0",
            "OWD",
            "LD_LIBRARY_PATH",
            "GDK_PIXBUF_MODULE_FILE",
            "GI_TYPELIB_PATH",
            "GST_PLUGIN_SCANNER",
        ] {
            assert!(!sanitized.contains_key(removed), "{removed} should be removed");
        }
        assert_eq!(
            sanitized.get("APPIMAGE_EXTRACT_AND_RUN").map(OsString::as_os_str),
            Some(OsStr::new("1"))
        );
        assert_eq!(
            sanitized.get("HOME").map(OsString::as_os_str),
            Some(OsStr::new("/home/user"))
        );
        assert_eq!(
            sanitized.get("GIO_MODULE_DIR").map(OsString::as_os_str),
            Some(OsStr::new("/usr/lib/x86_64-linux-gnu/gio/modules"))
        );
        assert_eq!(
            std::env::split_paths(sanitized.get("PATH").unwrap()).collect::<Vec<_>>(),
            vec![
                PathBuf::from("/tmp/.mount_FireliOLD2/usr/bin"),
                PathBuf::from("/usr/bin"),
            ]
        );
        assert_eq!(
            std::env::split_paths(sanitized.get("XDG_DATA_DIRS").unwrap()).collect::<Vec<_>>(),
            vec![PathBuf::from("/usr/local/share"), PathBuf::from("/usr/share")]
        );
    }

    #[test]
    fn verify_signed_sha256sums_rejects_invalid_keys_and_signatures() {
        let err = verify_signed_sha256sums(b"abc  file.deb\n", "bad-sig", "bad-key", "1.6.0")
            .expect_err("invalid key must fail");
        assert!(err.contains("Invalid updater public key"));
    }

    fn write_test_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let file = File::create(path).expect("create zip");
        let mut writer = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        for (name, bytes) in entries {
            writer.start_file(*name, options).expect("start zip entry");
            writer.write_all(bytes).expect("write zip entry");
        }
        writer.finish().expect("finish zip");
    }

    fn portable_fixture_file(path: &str, data: &[u8]) -> PortableFile {
        PortableFile {
            path: path.to_string(),
            sha256: sha256_hex(Sha256::new_with_prefix(data)),
        }
    }

    #[tokio::test]
    async fn portable_stage_lives_until_cancelled_extraction_finishes() {
        let stage = tempfile::tempdir().unwrap();
        let path = stage.path().to_owned();
        let (started, ready) = tokio::sync::oneshot::channel();
        let (resume, wait) = std::sync::mpsc::channel();
        let (finished, result) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(prepare_portable_stage(stage, move |payload| {
            fs::create_dir(payload).unwrap();
            started.send(()).unwrap();
            wait.recv_timeout(Duration::from_secs(10)).unwrap();
            finished
                .send(fs::write(payload.join("file"), b"ok"))
                .unwrap();
            Err("interrupted".into())
        }));
        ready.await.unwrap();
        task.abort();
        assert!(matches!(task.await, Err(error) if error.is_cancelled()));
        assert!(path.is_dir());
        resume.send(()).unwrap();
        result.await.unwrap().unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while path.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("cancelled extraction left a staging directory");
    }

    #[test]
    fn update_zip_bounds_the_raw_inventory_before_extraction() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("package.zip");
        write_test_zip(&archive, &[("one", b"123"), ("two", b"456")]);
        let open = |count, bytes| open_update_zip(File::open(&archive).unwrap(), 1..=count, bytes);
        assert!(open(2, 6).is_ok());
        assert!(open(1, 6).is_err());
        assert!(open(2, 5).is_err());
    }

    #[test]
    fn portable_zip_rejects_exact_duplicates_before_staging() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("portable.zip");
        let stage = dir.path().join("stage");
        write_test_zip(
            &archive,
            &[
                ("firelink.exe", b"first"),
                ("firelinx.exe", b"second"),
                ("portable.flag", b"portable"),
            ],
        );
        // ZipWriter refuses duplicates. Rename both copies of the second
        // filename in the local header and the central directory.
        let mut bytes = fs::read(&archive).unwrap();
        let offsets: Vec<_> = bytes
            .windows(b"firelinx.exe".len())
            .enumerate()
            .filter_map(|(i, name)| (name == b"firelinx.exe").then_some(i))
            .collect();
        assert_eq!(offsets.len(), 2);
        for offset in offsets {
            bytes[offset + 7] = b'k';
        }
        fs::write(&archive, bytes).unwrap();
        assert!(
            extract_portable_zip_safely(File::open(archive).unwrap(), &stage, "1.6.0").is_err()
        );
        assert!(!stage.exists());
    }

    #[test]
    fn portable_zip_validates_windows_paths_and_file_level_contents() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("portable.zip");
        let extract = |dest: &str| {
            extract_portable_zip_safely(
                File::open(&archive).unwrap(),
                &dir.path().join(dest),
                "1.6.0",
            )
        };
        let required: [(&str, &[u8]); 2] =
            [("firelink.exe", b"exe"), ("portable.flag", b"portable")];
        let mut entries = required.to_vec();
        entries.push(("Binaries/Aria2c.exe", b"aria2"));
        write_test_zip(&archive, &entries);
        assert_eq!(
            extract("valid").unwrap(),
            vec![
                portable_fixture_file("Binaries/Aria2c.exe", b"aria2"),
                portable_fixture_file("firelink.exe", b"exe"),
                portable_fixture_file("portable.flag", b"portable"),
            ]
        );
        for (i, path) in [
            "../escape",
            "tools/../data/save.db",
            "data./save.db",
            "data/save.db",
            "tools/COM1.log",
            "tools/file:alternate",
            "tools/FILE~1.DLL",
            ".firelink-update-stage-copy/payload",
            "Firelink.EXE",
            "tools/file ",
        ]
        .iter()
        .enumerate()
        {
            let mut entries = required.to_vec();
            entries.push((path, b"unexpected"));
            write_test_zip(&archive, &entries);
            assert!(extract(&format!("invalid-{i}")).is_err(), "{path}");
        }
        write_test_zip(&archive, &[("firelink.exe", b"exe")]);
        assert!(extract("missing-marker").is_err());

        let manifest = PortableManifest {
            version: "1.6.0".into(),
            files: required
                .iter()
                .map(|(path, data)| portable_fixture_file(path, data))
                .collect(),
        };
        let encoded = serde_json::to_vec(&manifest).unwrap();
        let mut entries = required.to_vec();
        entries.push((PORTABLE_MANIFEST_FILENAME, &encoded));
        write_test_zip(&archive, &entries);
        assert!(extract("matching-manifest").is_ok());
        assert!(extract_portable_zip_safely(
            File::open(&archive).unwrap(),
            &dir.path().join("wrong-version"),
            "1.6.1"
        )
        .is_err());
        entries[0] = ("firelink.exe", b"changed");
        write_test_zip(&archive, &entries);
        assert!(extract("mismatched-manifest").is_err());
    }

    #[test]
    fn portable_swap_plans_only_proven_files_and_migrates_a_legacy_install() {
        let root = tempfile::tempdir().unwrap();
        let install = root.path().join("install");
        let payload = root.path().join("payload");
        fs::create_dir_all(install.join("binaries")).unwrap();
        fs::create_dir_all(install.join("data")).unwrap();
        fs::create_dir(&payload).unwrap();
        let exe = install.join("custom Firelink.exe");
        fs::write(&exe, b"old").unwrap();
        fs::write(install.join("portable.flag"), b"portable").unwrap();
        fs::write(install.join("binaries/engine.exe"), b"engine").unwrap();
        fs::write(install.join("binaries/user-file"), b"keep").unwrap();
        fs::write(install.join("data/firelink.db"), b"keep").unwrap();
        let files = || {
            vec![
                portable_fixture_file("binaries/engine.exe", b"engine"),
                portable_fixture_file("firelink.exe", b"new"),
                portable_fixture_file("portable.flag", b"portable"),
            ]
        };
        let swap =
            prepare_portable_swap(&install, &payload, &exe, "1.5.3", "1.6.0", files()).unwrap();
        let replace: Vec<_> = swap.replace.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(
            replace,
            [
                "binaries/engine.exe",
                "custom Firelink.exe",
                "portable.flag"
            ]
        );
        assert_eq!(
            read_existing_portable_manifest(&payload, "1.6.0").unwrap(),
            files()
        );

        fs::write(install.join("binaries/engine.exe"), b"unrecognized").unwrap();
        assert!(
            prepare_portable_swap(&install, &payload, &exe, "1.5.3", "1.6.0", files())
                .err()
                .unwrap()
                .contains("unrecognized file")
        );
        assert_eq!(
            fs::read(install.join("binaries/user-file")).unwrap(),
            b"keep"
        );
        assert_eq!(fs::read(install.join("data/firelink.db")).unwrap(), b"keep");
    }

    #[test]
    fn portable_swap_uses_installed_hashes_for_changed_and_retired_files() {
        let root = tempfile::tempdir().unwrap();
        let install = root.path().join("install");
        let payload = root.path().join("payload");
        fs::create_dir_all(install.join("binaries")).unwrap();
        fs::create_dir(&payload).unwrap();
        for (path, bytes) in [
            ("firelink.exe", b"old".as_slice()),
            ("binaries/engine.exe", b"old engine"),
            ("binaries/retired.dll", b"old library"),
            ("binaries/custom.dll", b"modified"),
        ] {
            fs::write(install.join(path), bytes).unwrap();
        }
        let manifest = PortableManifest {
            version: "1.5.3".into(),
            files: vec![
                portable_fixture_file("binaries/engine.exe", b"old engine"),
                portable_fixture_file("binaries/retired.dll", b"old library"),
                portable_fixture_file("binaries/custom.dll", b"original"),
            ],
        };
        fs::write(
            install.join(PORTABLE_MANIFEST_FILENAME),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        let swap = prepare_portable_swap(
            &install,
            &payload,
            &install.join("firelink.exe"),
            "1.5.3",
            "1.6.0",
            vec![
                portable_fixture_file("binaries/engine.exe", b"new engine"),
                portable_fixture_file("firelink.exe", b"new"),
            ],
        )
        .unwrap();
        let replace: Vec<_> = swap.replace.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(
            replace,
            [
                PORTABLE_MANIFEST_FILENAME,
                "binaries/engine.exe",
                "binaries/retired.dll",
                "firelink.exe"
            ]
        );
    }

    #[test]
    fn portable_release_archive_uses_the_client_validator() {
        let Some(path) = std::env::var_os("FIRELINK_RELEASE_PORTABLE_ZIP") else {
            return;
        };
        let version = std::env::var("FIRELINK_RELEASE_PORTABLE_VERSION").expect("release version");
        let directory = tempfile::tempdir().unwrap();
        let mut archive = zip::ZipArchive::new(File::open(&path).expect("open final portable ZIP"))
            .expect("read final portable ZIP");
        assert!(
            archive.by_name(PORTABLE_MANIFEST_FILENAME).is_ok(),
            "release ZIP must seed the installed file manifest"
        );
        let files = extract_portable_zip_safely(
            File::open(path).expect("open final portable ZIP"),
            &directory.path().join("payload"),
            &version,
        )
        .expect("validate final portable ZIP with the client extractor");
        assert!(!files.is_empty());
    }

    #[test]
    fn portable_zip_extracts_the_verified_handle_after_its_path_changes() {
        let directory = tempfile::tempdir().unwrap();
        let archive = directory.path().join("portable.zip");
        write_test_zip(
            &archive,
            &[("firelink.exe", b"exe"), ("portable.flag", b"portable")],
        );
        let file = File::open(&archive).unwrap();
        let sha256 = hash_update_file(File::open(&archive).unwrap(), MAX_UPDATE_BYTES).unwrap();
        fs::rename(&archive, directory.path().join("original.zip")).unwrap();
        fs::write(&archive, b"replacement").unwrap();
        let payload = directory.path().join("payload");
        verify_and_extract_portable_zip(file, &sha256, &payload, "1.6.0").unwrap();
        assert_eq!(fs::read(payload.join("firelink.exe")).unwrap(), b"exe");
    }

    #[cfg(windows)]
    #[test]
    fn portable_powershell_commits_and_rolls_back_with_literal_unicode_paths() {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};

        let system32 = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        let runtime = system32.join("where.exe");
        for install_succeeds in [true, false] {
            let directory = tempfile::tempdir().unwrap();
            let root = directory.path().join("Firelink [test] ‘中文’ O'Connor");
            let stage = root.join(".firelink-update-stage-test");
            let payload = stage.join("payload");
            let exe = root.join("firelink.exe");
            fs::create_dir_all(payload.join("binaries")).unwrap();
            fs::create_dir_all(root.join("binaries")).unwrap();
            fs::create_dir(root.join("data")).unwrap();
            fs::copy(&runtime, &exe).unwrap();
            fs::write(root.join("binaries/engine.dll"), b"old engine").unwrap();
            fs::write(root.join("binaries/unrelated.txt"), b"keep").unwrap();
            fs::write(root.join("data/firelink.db"), b"database").unwrap();
            fs::write(payload.join("binaries/engine.dll"), b"new engine").unwrap();
            let mut install = vec![portable_fixture_file("binaries/engine.dll", b"new engine")];
            if install_succeeds {
                fs::copy(&runtime, payload.join("firelink.exe")).unwrap();
                install.push(portable_fixture_file(
                    "firelink.exe",
                    &fs::read(&runtime).unwrap(),
                ));
            }
            let swap = PortableSwap {
                replace: vec![
                    portable_fixture_file("firelink.exe", &fs::read(&exe).unwrap()),
                    portable_fixture_file("binaries/engine.dll", b"old engine"),
                ],
                install,
            };
            let mut parent = Command::new(system32.join("ping.exe"))
                .args(["-n", "25", "127.0.0.1"])
                .stdout(Stdio::null())
                .creation_flags(0x0800_0000)
                .spawn()
                .unwrap();
            let helper =
                launch_portable_swap_helper(&root, &stage, &payload, &exe, swap, parent.id());
            assert!(root.join("firelink.exe").is_file());
            parent.kill().unwrap();
            parent.wait().unwrap();
            let status = helper.unwrap().wait().unwrap();
            assert_eq!(status.success(), install_succeeds);
            assert!(exe.is_file());
            assert!(!stage.exists());
            let expected: &[u8] = if install_succeeds {
                b"new engine"
            } else {
                b"old engine"
            };
            assert_eq!(
                fs::read(root.join("binaries/engine.dll")).unwrap(),
                expected
            );
            assert_eq!(
                fs::read(root.join("binaries/unrelated.txt")).unwrap(),
                b"keep"
            );
            assert_eq!(
                fs::read(root.join("data/firelink.db")).unwrap(),
                b"database"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn portable_powershell_preserves_backup_if_a_locked_file_blocks_restore() {
        use std::os::windows::{fs::OpenOptionsExt, process::CommandExt};
        use std::process::{Command, Stdio};
        use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

        let system32 = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let stage = root.join(".firelink-update-stage-test");
        let payload = stage.join("payload");
        fs::create_dir_all(&payload).unwrap();
        let exe = root.join("firelink.exe");
        let engine = root.join("engine.dll");
        fs::write(&engine, b"old engine").unwrap();
        fs::write(payload.join("engine.dll"), b"new engine").unwrap();
        fs::write(payload.join("locked.dll"), b"locked staging file").unwrap();
        let hold_staged_file = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(payload.join("locked.dll"))
            .unwrap();
        let swap = PortableSwap {
            replace: vec![portable_fixture_file("engine.dll", b"old engine")],
            install: vec![
                portable_fixture_file("engine.dll", b"new engine"),
                portable_fixture_file("locked.dll", b"locked staging file"),
            ],
        };
        let mut parent = Command::new(system32.join("ping.exe"))
            .args(["-n", "25", "127.0.0.1"])
            .stdout(Stdio::null())
            .creation_flags(0x0800_0000)
            .spawn()
            .unwrap();
        let helper = launch_portable_swap_helper(root, &stage, &payload, &exe, swap, parent.id());
        parent.kill().unwrap();
        parent.wait().unwrap();
        let mut helper = helper.unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        let hold_installed_file = loop {
            if fs::read(&engine).is_ok_and(|bytes| bytes == b"new engine") {
                break fs::OpenOptions::new()
                    .read(true)
                    .share_mode(FILE_SHARE_READ)
                    .open(&engine)
                    .unwrap();
            }
            assert!(
                Instant::now() < deadline && helper.try_wait().unwrap().is_none(),
                "the helper exited or timed out before installing the engine"
            );
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(!helper.wait().unwrap().success());
        assert_eq!(
            fs::read(stage.join("backup/engine.dll")).unwrap(),
            b"old engine"
        );
        assert!(stage.join("failure.txt").is_file());
        drop((hold_staged_file, hold_installed_file));
    }

    #[test]
    fn portable_stage_dir_cleans_up_unless_disarmed() {
        let root = tempfile::tempdir().expect("tempdir");
        let armed_path = root.path().join("armed");
        fs::create_dir_all(&armed_path).expect("mkdir armed");
        {
            let _guard = PortableStageDir::new(armed_path.clone());
        }
        assert!(!armed_path.exists());

        let disarmed_path = root.path().join("disarmed");
        fs::create_dir_all(&disarmed_path).expect("mkdir disarmed");
        {
            let mut guard = PortableStageDir::new(disarmed_path.clone());
            guard.disarm();
        }
        assert!(disarmed_path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn macos_capability_falls_back_to_dmg_when_ancestor_directory_is_symlinked() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().expect("tempdir");
        let canonical_root = fs::canonicalize(temp.path()).expect("canonicalize tempdir");
        let real_apps = canonical_root.join("RealApplications");
        let real_exe = real_apps.join("Firelink.app/Contents/MacOS/firelink");
        fs::create_dir_all(real_exe.parent().expect("parent")).expect("mkdir");
        fs::write(&real_exe, b"binary").expect("write exe");

        assert_eq!(
            detect_macos_capability_for_exe_with_ro_check(Some(&real_exe), |_| false),
            UpdateInstallCapability::SelfUpdate
        );

        let linked_apps = canonical_root.join("LinkedApplications");
        symlink(&real_apps, &linked_apps).expect("symlink ancestor");
        let linked_exe = linked_apps.join("Firelink.app/Contents/MacOS/firelink");
        assert_eq!(
            detect_macos_capability_for_exe_with_ro_check(Some(&linked_exe), |_| false),
            UpdateInstallCapability::PackageDownload {
                package_kind: UpdatePackageKind::MacOsDmg
            }
        );
    }

    #[test]
    fn parse_latest_manifest_metadata_handles_up_to_date_and_available_releases() {
        let current = semver::Version::parse("1.6.2").unwrap();
        let up_to_date = serde_json::json!({
            "version": "1.6.2",
            "notes": "Current notes",
            "pub_date": "2026-01-01T00:00:00Z"
        });
        assert!(matches!(
            parse_latest_manifest_metadata(&up_to_date, &current).unwrap(),
            UpdaterEndpointCheck::UpToDate { latest_version } if latest_version == "1.6.2"
        ));

        let newer = serde_json::json!({
            "version": "1.7.0",
            "notes": "Release 1.7.0 notes",
            "pub_date": "2026-06-01T12:00:00Z",
            "history": {
                "1.6.3": "Bug fixes"
            }
        });
        match parse_latest_manifest_metadata(&newer, &current).unwrap() {
            UpdaterEndpointCheck::UpdateAvailable(release) => {
                assert_eq!(release.version, "1.7.0");
                assert_eq!(release.release_notes.as_deref(), Some("Release 1.7.0 notes"));
                assert_eq!(release.published_at.as_deref(), Some("2026-06-01T12:00:00Z"));
                assert_eq!(release.history, vec![("1.6.3".to_string(), "Bug fixes".to_string())]);
            }
            UpdaterEndpointCheck::UpToDate { .. } => panic!("expected newer release"),
        }

        let prerelease = serde_json::json!({ "version": "1.7.0-beta.1" });
        assert!(parse_latest_manifest_metadata(&prerelease, &current).is_err());

        let v163 = semver::Version::parse("1.6.3").unwrap();
        let v164 = semver::Version::parse("1.6.4").unwrap();
        assert!(matches!(
            classify_missing_endpoint_update(&v163, &v163).unwrap(),
            UpdaterEndpointCheck::UpToDate { latest_version } if latest_version == "1.6.3"
        ));
        assert!(matches!(
            classify_missing_endpoint_update(&v163, &v164).unwrap(),
            UpdaterEndpointCheck::UpToDate { latest_version } if latest_version == "1.6.3"
        ));
        assert!(classify_missing_endpoint_update(&v164, &v163).is_err());
    }

    #[test]
    fn pe_executable_header_requires_mz_magic() {
        assert!(has_pe_executable_header(b"MZ\x90\x00"));
        assert!(!has_pe_executable_header(b"PK\x03\x04"));
        assert!(!has_pe_executable_header(b"M"));
    }

    #[test]
    fn detects_recent_legacy_v16x_pre_update_backups_and_ignores_stale_or_other_versions() {
        let dir = tempfile::tempdir().expect("tempdir");
        let now = SystemTime::now();
        assert!(!has_recent_pre_update_backup_for_versions(
            dir.path(),
            LEGACY_CLI_REPLAY_VERSIONS,
            now,
            LEGACY_PRE_UPDATE_RESTART_WINDOW,
        ));

        let v163_backup = dir
            .path()
            .join("firelink.sqlite.backup-pre-update-v1.6.3-1735000000000-aaa");
        fs::write(&v163_backup, b"backup").expect("write v1.6.3 backup");
        assert!(!has_recent_pre_update_backup_for_versions(
            dir.path(),
            LEGACY_CLI_REPLAY_VERSIONS,
            now,
            LEGACY_PRE_UPDATE_RESTART_WINDOW,
        ));

        for version in LEGACY_CLI_REPLAY_VERSIONS {
            let scoped = tempfile::tempdir().expect("scoped tempdir");
            let backup = scoped
                .path()
                .join(format!("firelink.sqlite.backup-pre-update-v{version}-1735000000000-bbb"));
            fs::write(&backup, b"backup").expect("write legacy backup");
            let mtime = fs::metadata(&backup).unwrap().modified().unwrap();
            assert!(has_recent_pre_update_backup_for_versions(
                scoped.path(),
                LEGACY_CLI_REPLAY_VERSIONS,
                mtime + Duration::from_secs(300),
                LEGACY_PRE_UPDATE_RESTART_WINDOW,
            ));
            assert!(!has_recent_pre_update_backup_for_versions(
                scoped.path(),
                LEGACY_CLI_REPLAY_VERSIONS,
                mtime + Duration::from_secs(700),
                LEGACY_PRE_UPDATE_RESTART_WINDOW,
            ));
        }
    }

    #[test]
    fn cleans_stale_staged_installers_and_portable_stages_only_after_age_threshold() {
        let temp = tempfile::tempdir().expect("tempdir");
        let staged_installer = temp.path().join("firelink-update-abc123.exe");
        let unrelated_exe = temp.path().join("other-installer.exe");
        fs::write(&staged_installer, b"MZ").expect("write staged installer");
        fs::write(&unrelated_exe, b"MZ").expect("write unrelated exe");
        let mtime = fs::metadata(&staged_installer).unwrap().modified().unwrap();

        cleanup_stale_staged_installers_in(temp.path(), mtime + Duration::from_secs(30));
        assert!(staged_installer.exists(), "fresh installer must be retained");
        assert!(unrelated_exe.exists());

        cleanup_stale_staged_installers_in(temp.path(), mtime + Duration::from_secs(3700));
        assert!(!staged_installer.exists(), "stale installer should be pruned");
        assert!(unrelated_exe.exists(), "unrelated files must stay untouched");

        let portable = tempfile::tempdir().expect("portable root");
        let normal_stage = portable.path().join(".firelink-update-stage-normal");
        let failed_stage = portable.path().join(".firelink-update-stage-failed");
        let data_dir = portable.path().join("data");
        fs::create_dir_all(&normal_stage).unwrap();
        fs::create_dir_all(&failed_stage).unwrap();
        fs::create_dir_all(&data_dir).unwrap();
        fs::write(failed_stage.join("failure.txt"), "swap rolled back").unwrap();
        let stage_mtime = fs::metadata(&normal_stage).unwrap().modified().unwrap();

        cleanup_stale_portable_stages_in(portable.path(), stage_mtime + Duration::from_secs(3700));
        assert!(!normal_stage.exists(), "stale normal stage should be pruned");
        assert!(failed_stage.exists(), "failed stage with failure.txt stays for 24h");
        assert!(data_dir.exists(), "portable data directory must never be touched");

        cleanup_stale_portable_stages_in(
            portable.path(),
            stage_mtime + Duration::from_secs(25 * 60 * 60),
        );
        assert!(!failed_stage.exists(), "old failed stage should eventually be pruned");
        assert!(data_dir.exists());
    }
}
