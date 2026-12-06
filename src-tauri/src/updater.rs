#[cfg(any(target_os = "windows", test))]
use std::collections::BTreeSet;
use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{Emitter, Manager};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};
use ts_rs::TS;

pub const APP_UPDATE_PROGRESS_EVENT: &str = "app-update-progress";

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
        entries_to_replace: Vec<String>,
        entries_to_install: Vec<String>,
    },
}

pub(crate) struct UpdateAtExit {
    payload: Option<UpdateAtExitPayload>,
    restart_after_apply: bool,
    result: tokio::sync::oneshot::Sender<Result<(), String>>,
    _operation: InstallInProgressGuard,
}

#[derive(Default)]
pub struct PendingAppUpdateState {
    downloaded_package: Mutex<Option<VerifiedPackage>>,
    in_progress: Arc<AtomicBool>,
}

impl UpdateAtExit {
    pub(crate) fn should_restart_after_apply(&self) -> bool {
        self.restart_after_apply
    }

    pub(crate) fn preparing_restart(&self, app: &tauri::AppHandle) {
        let _ = app.emit(
            APP_UPDATE_PROGRESS_EVENT,
            AppUpdateProgressEvent::PreparingRestart,
        );
    }

    pub(crate) async fn apply(&mut self, app: &tauri::AppHandle) -> Result<(), String> {
        let payload = self.payload.take().expect("update applied once");
        let app = app.clone();
        tokio::task::spawn_blocking(move || {
            let db = app.state::<crate::db::DbState>();
            db.create_pre_update_backup(&app.package_info().version.to_string())
                .map_err(|error| {
                    format!("Could not back up the database before updating: {error}")
                })?;

            let _ = app.emit(
                APP_UPDATE_PROGRESS_EVENT,
                AppUpdateProgressEvent::Installing,
            );
            match payload {
                UpdateAtExitPayload::TauriUpdate(update, bytes) => {
                    #[cfg(target_os = "linux")]
                    return replace_appimage(&update, &bytes);
                    #[cfg(not(target_os = "linux"))]
                    update
                        .install(bytes)
                        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))
                }
                #[cfg(target_os = "windows")]
                UpdateAtExitPayload::WindowsPortable {
                    install_dir,
                    mut stage_dir,
                    payload_dir,
                    entries_to_replace,
                    entries_to_install,
                } => {
                    spawn_portable_swap_helper(
                        &install_dir,
                        stage_dir.path(),
                        &payload_dir,
                        &entries_to_replace,
                        &entries_to_install,
                    )?;
                    stage_dir.disarm();
                    Ok(())
                }
            }
        })
        .await
        .map_err(|error| format!("Update installer task failed: {error}"))?
    }

    pub(crate) fn complete(self, result: Result<(), String>) {
        let _ = self.result.send(result);
    }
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

fn read_updater_pubkey(app_handle: &tauri::AppHandle) -> Option<String> {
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
fn find_enclosing_app_bundle(exe_path: &Path) -> Option<PathBuf> {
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

#[cfg(target_os = "macos")]
fn detect_macos_capability_for_exe(exe_path: Option<&Path>) -> UpdateInstallCapability {
    detect_macos_capability_with_ro_check(exe_path, |dir| !dir.is_dir() || is_mount_read_only(dir))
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

#[cfg(target_os = "linux")]
fn detect_linux_package_kind() -> Option<UpdatePackageKind> {
    if std::process::Command::new("dpkg-query")
        .args(["-W", "-f=${Status}", "firelink"])
        .output()
        .is_ok_and(|out| out.status.success())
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
    fallback_package_kind: Option<UpdatePackageKind>,
) -> UpdateInstallCapability {
    let system_fallback = || match fallback_package_kind {
        Some(package_kind) => UpdateInstallCapability::PackageDownload { package_kind },
        None => UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::LinuxSystemPackage,
        },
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
        let appimage_env = running_appimage();
        return detect_linux_capability_for_appimage(
            appimage_env.as_deref().map(Path::as_os_str),
            detect_linux_package_kind(),
        );
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::UnsupportedPlatform,
        }
    }
}

async fn load_update(
    app: &tauri::AppHandle,
    proxy: Option<&str>,
) -> Result<Option<Update>, String> {
    let endpoint = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("endpoints"))
        .and_then(|endpoints| endpoints.get(0))
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "No update manifest endpoint is configured.".to_string())?;
    let metadata = fetch_release_json(endpoint, proxy).await?;
    let builder = app.updater_builder();
    // The default Windows hook hides windows and drops Tauri resources before
    // ShellExecute reports whether it launched. Keep them intact for recovery.
    #[cfg(target_os = "windows")]
    let builder = builder.on_before_exit(|| {});
    builder
        .build()
        .and_then(|updater| updater.restore_update(metadata))
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))
}

pub(crate) async fn check_updater_endpoint(
    app_handle: &tauri::AppHandle,
    proxy: Option<&str>,
) -> Result<Option<AvailableUpdaterRelease>, String> {
    let Some(update) = load_update(app_handle, proxy).await? else {
        return Ok(None);
    };
    validate_update_target(&update, &app_handle.package_info().version)?;
    Ok(Some(AvailableUpdaterRelease {
        version: update.version,
        release_notes: update.body,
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

fn decode_tauri_signature_text(encoded: &str) -> Result<String, String> {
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
) -> Result<T, String> {
    let client = update_http_client(proxy, Duration::from_secs(15))?;
    let mut bytes = Vec::new();
    download_release_bytes(&client, url, MAX_RELEASE_JSON_BYTES, |chunk, _, _| {
        bytes.extend_from_slice(chunk);
        Ok(())
    })
    .await?;
    serde_json::from_slice(&bytes).map_err(|error| format!("Invalid release metadata: {error}"))
}

fn update_http_client(proxy: Option<&str>, timeout: Duration) -> Result<reqwest::Client, String> {
    crate::ensure_reqwest_crypto_provider();
    crate::network::NetworkRoute::from_proxy(proxy)
        .configure_reqwest(
            reqwest::Client::builder()
                .user_agent("Firelink")
                .https_only(true)
                .connect_timeout(Duration::from_secs(15))
                .read_timeout(Duration::from_secs(30))
                .timeout(timeout),
        )?
        .build()
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))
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

fn update_progress(app: &tauri::AppHandle) -> impl FnMut(u64, Option<u64>) + '_ {
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    move |downloaded_bytes, total_bytes| {
        if last_emit.elapsed() >= Duration::from_millis(100)
            || total_bytes == Some(downloaded_bytes)
        {
            last_emit = Instant::now();
            let _ = app.emit(
                APP_UPDATE_PROGRESS_EVENT,
                AppUpdateProgressEvent::Downloading {
                    downloaded_bytes,
                    total_bytes,
                },
            );
        }
    }
}

async fn download_verified_release_asset(
    app: &tauri::AppHandle,
    version: &str,
    name: &str,
    destination: &Path,
    proxy: Option<&str>,
) -> Result<String, String> {
    let pubkey = read_updater_pubkey(app)
        .ok_or_else(|| "Updater public key is not configured.".to_string())?;
    let metadata = update_http_client(proxy, Duration::from_secs(15))?;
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
    let expected = verify_signed_sha256sums(&sums, signature, &pubkey, version)?
        .remove(name)
        .ok_or_else(|| format!("Release checksums do not contain an entry for '{name}'."))?;
    let mut file =
        tempfile::NamedTempFile::new_in(destination.parent().expect("package directory"))
            .map_err(|error| format!("Failed to create temporary update file: {error}"))?;
    let mut hash = Sha256::new();
    let mut progress = update_progress(app);
    let client = update_http_client(proxy, Duration::from_secs(30 * 60))?;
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

    let _ = app.emit(APP_UPDATE_PROGRESS_EVENT, AppUpdateProgressEvent::Verifying);
    if sha256_hex(hash) != expected {
        return Err(format!("Downloaded update checksum mismatch for '{name}'."));
    }
    file.as_file()
        .sync_all()
        .map_err(|error| format!("Failed flushing update file: {error}"))?;
    file.persist_noclobber(destination)
        .map_err(|error| format!("Failed to finalize verified update file: {error}"))?;
    Ok(expected)
}

#[cfg(target_os = "linux")]
fn replace_appimage(update: &Update, bytes: &[u8]) -> Result<(), String> {
    let path = running_appimage()
        .ok_or_else(|| "The running AppImage is no longer available.".to_string())?;
    update
        .verify(bytes)
        .map_err(|error| format!("AppImage signature verification failed: {error}"))?;
    replace_appimage_file(&path, bytes)
        .map_err(|error| format!("Could not replace the running AppImage: {error}"))
}

#[cfg(any(target_os = "linux", test))]
fn replace_appimage_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if !has_appimage_header(bytes) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "Invalid AppImage header",
        ));
    }
    let mut staged =
        tempfile::NamedTempFile::new_in(path.parent().ok_or(std::io::ErrorKind::InvalidInput)?)?;
    staged.write_all(bytes)?;
    staged
        .as_file()
        .set_permissions(path.metadata()?.permissions())?;
    staged.as_file().sync_all()?;
    // The running image remains available until the fully written replacement is renamed over it.
    staged.persist(path).map_err(|error| error.error)?;
    Ok(())
}

#[cfg(any(target_os = "linux", test))]
fn has_appimage_header(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x7fELF") && bytes.get(8..11) == Some(b"AI\x02")
}

#[cfg(target_os = "linux")]
fn running_appimage() -> Option<PathBuf> {
    let path = PathBuf::from(std::env::var_os("APPIMAGE")?);
    let appdir = fs::canonicalize(std::env::var_os("APPDIR")?).ok()?;
    if !std::env::current_exe().ok()?.starts_with(appdir)
        || !path.is_absolute()
        || !fs::symlink_metadata(&path).ok()?.file_type().is_file()
    {
        return None;
    }
    let mut header = [0; 11];
    File::open(&path).ok()?.read_exact(&mut header).ok()?;
    has_appimage_header(&header).then_some(path)
}

#[cfg(any(target_os = "windows", test))]
const PORTABLE_MANIFEST_FILENAME: &str = ".firelink-portable-manifest.json";
#[cfg(any(target_os = "windows", test))]
const MAX_PORTABLE_ZIP_ENTRIES: usize = 2_000;
#[cfg(any(target_os = "windows", test))]
const MAX_PORTABLE_UNCOMPRESSED_BYTES: u64 = 1024 * 1024 * 1024;

#[cfg(any(target_os = "windows", test))]
#[derive(Serialize, Deserialize)]
struct PortableManifest {
    version: String,
    entries: Vec<String>,
}

#[cfg(any(target_os = "windows", test))]
fn is_safe_portable_entry_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && name != "."
        && name != ".."
        && !name.eq_ignore_ascii_case("data")
        && !name.to_ascii_lowercase().starts_with(".firelink-update-")
}

#[cfg(any(target_os = "windows", test))]
fn extract_portable_zip_safely(zip_path: &Path, extract_dir: &Path) -> Result<Vec<String>, String> {
    let file = File::open(zip_path)
        .map_err(|error| format!("Failed to open downloaded portable update ZIP: {error}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("Invalid portable update ZIP archive: {error}"))?;
    if archive.is_empty() || archive.len() > MAX_PORTABLE_ZIP_ENTRIES {
        return Err("Portable update archive entry count is invalid.".to_string());
    }

    fs::create_dir_all(extract_dir)
        .map_err(|error| format!("Failed to create portable staging directory: {error}"))?;

    let mut total_uncompressed: u64 = 0;
    let mut top_level_entries = BTreeSet::new();

    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("Failed reading portable update entry: {error}"))?;
        if entry.is_symlink() {
            return Err("Portable update archive contains an unsupported symbolic link.".to_string());
        }
        let Some(rel_path) = entry.enclosed_name().map(PathBuf::from) else {
            return Err("Portable update archive contains an unsafe entry path.".to_string());
        };
        let Some(first_component) = rel_path.components().next().and_then(|component| match component {
            std::path::Component::Normal(part) => part.to_str(),
            _ => None,
        }) else {
            continue;
        };
        if !is_safe_portable_entry_name(first_component)
            || first_component.eq_ignore_ascii_case(PORTABLE_MANIFEST_FILENAME)
        {
            return Err(format!(
                "Portable update archive contains a reserved entry '{first_component}'."
            ));
        }
        top_level_entries.insert(first_component.to_string());

        let dest_path = extract_dir.join(&rel_path);
        if entry.is_dir() {
            fs::create_dir_all(&dest_path)
                .map_err(|error| format!("Failed creating portable update directory: {error}"))?;
            continue;
        }
        if let Some(parent) = dest_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("Failed creating portable update directory: {error}"))?;
        }
        let mut out = File::create(&dest_path)
            .map_err(|error| format!("Failed creating portable update file: {error}"))?;
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let count = entry
                .read(&mut buffer)
                .map_err(|error| format!("Failed extracting portable update file: {error}"))?;
            if count == 0 {
                break;
            }
            total_uncompressed = total_uncompressed.saturating_add(count as u64);
            if total_uncompressed > MAX_PORTABLE_UNCOMPRESSED_BYTES {
                return Err("Portable update archive exceeds the maximum extracted size.".to_string());
            }
            out.write_all(&buffer[..count])
                .map_err(|error| format!("Failed writing portable update file: {error}"))?;
        }
        out.sync_all()
            .map_err(|error| format!("Failed flushing portable update file: {error}"))?;
    }

    if !extract_dir.join("firelink.exe").is_file()
        || !extract_dir.join(crate::storage::PORTABLE_MARKER).is_file()
    {
        return Err(
            "Portable update archive is missing required Firelink executable or portable marker."
                .to_string(),
        );
    }

    Ok(top_level_entries.into_iter().collect())
}

#[cfg(any(target_os = "windows", test))]
fn read_existing_portable_manifest(install_dir: &Path) -> Vec<String> {
    let manifest_path = install_dir.join(PORTABLE_MANIFEST_FILENAME);
    let Ok(raw) = fs::read_to_string(&manifest_path) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<PortableManifest>(&raw) else {
        return Vec::new();
    };
    parsed
        .entries
        .into_iter()
        .filter(|entry| is_safe_portable_entry_name(entry))
        .collect()
}

#[cfg(any(target_os = "windows", test))]
fn write_portable_manifest(payload_dir: &Path, version: &str, entries: &[String]) -> Result<(), String> {
    let manifest = PortableManifest {
        version: version.to_string(),
        entries: entries
            .iter()
            .filter(|entry| is_safe_portable_entry_name(entry))
            .cloned()
            .collect(),
    };
    let serialized = serde_json::to_vec_pretty(&manifest)
        .map_err(|error| format!("Failed to serialize portable manifest: {error}"))?;
    let mut file = File::create(payload_dir.join(PORTABLE_MANIFEST_FILENAME))
        .map_err(|error| format!("Failed to write portable manifest: {error}"))?;
    file.write_all(&serialized)
        .map_err(|error| format!("Failed to write portable manifest: {error}"))?;
    file.sync_all()
        .map_err(|error| format!("Failed to flush portable manifest: {error}"))
}

#[cfg(any(target_os = "windows", test))]
fn compute_portable_swap_plan(
    existing_manifest: &[String],
    new_entries: &[String],
) -> (Vec<String>, Vec<String>) {
    let mut replace_set = BTreeSet::new();
    let mut install_set = BTreeSet::new();

    for entry in existing_manifest {
        if is_safe_portable_entry_name(entry) {
            replace_set.insert(entry.clone());
        }
    }
    for entry in new_entries {
        if is_safe_portable_entry_name(entry) {
            replace_set.insert(entry.clone());
            install_set.insert(entry.clone());
        }
    }
    replace_set.insert(PORTABLE_MANIFEST_FILENAME.to_string());
    install_set.insert(PORTABLE_MANIFEST_FILENAME.to_string());

    (
        replace_set.into_iter().collect(),
        install_set.into_iter().collect(),
    )
}

#[cfg(any(target_os = "windows", test))]
fn escape_powershell_single_quoted(value: &str) -> String {
    value.replace('\'', "''")
}

#[cfg(any(target_os = "windows", test))]
fn build_portable_swap_script(
    pid: u32,
    install_dir: &Path,
    stage_dir: &Path,
    payload_dir: &Path,
    backup_dir: &Path,
    entries_to_replace: &[String],
    entries_to_install: &[String],
) -> String {
    let format_ps_array = |items: &[String]| -> String {
        if items.is_empty() {
            return "@()".to_string();
        }
        let joined = items
            .iter()
            .map(|item| format!("'{}'", escape_powershell_single_quoted(item)))
            .collect::<Vec<_>>()
            .join(", ");
        format!("@({joined})")
    };

    let install_dir_ps = escape_powershell_single_quoted(&install_dir.to_string_lossy());
    let stage_dir_ps = escape_powershell_single_quoted(&stage_dir.to_string_lossy());
    let payload_dir_ps = escape_powershell_single_quoted(&payload_dir.to_string_lossy());
    let backup_dir_ps = escape_powershell_single_quoted(&backup_dir.to_string_lossy());
    let replace_arr = format_ps_array(entries_to_replace);
    let install_arr = format_ps_array(entries_to_install);

    format!(
        r#"$ErrorActionPreference = 'Stop'
$targetPid = {pid}
$installDir = '{install_dir_ps}'
$stageDir = '{stage_dir_ps}'
$payloadDir = '{payload_dir_ps}'
$backupDir = '{backup_dir_ps}'
$entriesToReplace = {replace_arr}
$entriesToInstall = {install_arr}

$exited = $false
for ($i = 0; $i -lt 240; $i++) {{
    $proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
    if (-not $proc -or $proc.ProcessName -ne 'firelink') {{
        $exited = $true
        break
    }}
    Start-Sleep -Milliseconds 250
}}
if (-not $exited) {{
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
    exit 1
}}

function Move-WithRetry([string]$src, [string]$dst) {{
    for ($attempt = 0; $attempt -lt 20; $attempt++) {{
        try {{
            Move-Item -LiteralPath $src -Destination $dst -Force
            return
        }} catch {{
            if ($attempt -eq 19) {{ throw }}
            Start-Sleep -Milliseconds 250
        }}
    }}
}}

New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
$backedUp = @()
$installed = @()

try {{
    foreach ($name in $entriesToReplace) {{
        $existingPath = Join-Path $installDir $name
        if (Test-Path -LiteralPath $existingPath) {{
            Move-WithRetry $existingPath (Join-Path $backupDir $name)
            $backedUp += $name
        }}
    }}
    foreach ($name in $entriesToInstall) {{
        $stagedPath = Join-Path $payloadDir $name
        Move-WithRetry $stagedPath (Join-Path $installDir $name)
        $installed += $name
    }}
}} catch {{
    foreach ($name in $installed) {{
        $installedPath = Join-Path $installDir $name
        if (Test-Path -LiteralPath $installedPath) {{
            Remove-Item -LiteralPath $installedPath -Recurse -Force -ErrorAction SilentlyContinue
        }}
    }}
    foreach ($name in $backedUp) {{
        $backupPath = Join-Path $backupDir $name
        if (Test-Path -LiteralPath $backupPath) {{
            Move-Item -LiteralPath $backupPath -Destination (Join-Path $installDir $name) -Force -ErrorAction SilentlyContinue
        }}
    }}
    Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
    $exePath = Join-Path $installDir 'firelink.exe'
    if (Test-Path -LiteralPath $exePath) {{
        Start-Process -FilePath $exePath -WorkingDirectory $installDir -ErrorAction SilentlyContinue
    }}
    exit 1
}}

Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
$newExe = Join-Path $installDir 'firelink.exe'
Start-Process -FilePath $newExe -WorkingDirectory $installDir
Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
"#
    )
}

#[cfg(target_os = "windows")]
fn spawn_portable_swap_helper(
    install_dir: &Path,
    stage_dir: &Path,
    payload_dir: &Path,
    entries_to_replace: &[String],
    entries_to_install: &[String],
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;

    let backup_dir = install_dir.join(format!(".firelink-update-backup-{}", uuid::Uuid::new_v4()));
    let script_path = stage_dir.join("apply-portable-update.ps1");
    let script = build_portable_swap_script(
        std::process::id(),
        install_dir,
        stage_dir,
        payload_dir,
        &backup_dir,
        entries_to_replace,
        entries_to_install,
    );
    fs::write(&script_path, script.as_bytes())
        .map_err(|error| format!("Failed to write portable update script: {error}"))?;

    std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
        ])
        .arg(&script_path)
        .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
        .spawn()
        .map_err(|error| format!("Failed to launch portable update helper: {error}"))?;
    Ok(())
}

#[tauri::command]
pub async fn install_app_update(
    caller: tauri::WebviewWindow,
    app_handle: tauri::AppHandle,
    version: String,
    proxy: Option<String>,
) -> Result<(), String> {
    crate::properties_window::ensure_main_window(&caller)?;
    let capability = detect_install_capability(&app_handle);
    match capability {
        UpdateInstallCapability::SelfUpdate => {
            let state = app_handle.state::<PendingAppUpdateState>();
            let operation = InstallInProgressGuard::try_acquire(&state.in_progress)?;
            let current = &app_handle.package_info().version;
            let expected = newer_stable_version(&version, current)?;
            let update = load_update(&app_handle, proxy.as_deref())
                .await?
                .ok_or_else(|| {
                    "No update is currently available. Check again for updates.".to_string()
                })?;
            validate_update_target(&update, current)?;
            if update.version != expected.to_string() {
                return Err("The available version changed. Check again for updates.".to_string());
            }

            let mut bytes = Vec::new();
            let mut progress = update_progress(&app_handle);
            let client = update_http_client(proxy.as_deref(), Duration::from_secs(30 * 60))?;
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
            let _ = app_handle.emit(APP_UPDATE_PROGRESS_EVENT, AppUpdateProgressEvent::Verifying);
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
                    payload: Some(UpdateAtExitPayload::TauriUpdate(update, bytes)),
                    restart_after_apply: true,
                    result,
                    _operation: operation,
                }),
            );
            completion
                .await
                .map_err(|_| "Firelink could not safely finish shutdown for the update.".to_string())?
        }
        #[cfg(target_os = "windows")]
        UpdateInstallCapability::PortableAutoUpdate => {
            let state = app_handle.state::<PendingAppUpdateState>();
            let operation = InstallInProgressGuard::try_acquire(&state.in_progress)?;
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
            download_verified_release_asset(
                &app_handle,
                &clean_version,
                &file_name,
                &zip_path,
                proxy.as_deref(),
            )
            .await?;

            let _ = app_handle.emit(APP_UPDATE_PROGRESS_EVENT, AppUpdateProgressEvent::Verifying);
            let payload_dir = stage_temp.path().join("payload");
            let install_dir_for_extract = install_dir.clone();
            let payload_dir_for_extract = payload_dir.clone();
            let version_for_manifest = clean_version.clone();
            let (entries_to_replace, entries_to_install) = tokio::task::spawn_blocking(move || {
                let new_entries = extract_portable_zip_safely(&zip_path, &payload_dir_for_extract)?;
                write_portable_manifest(&payload_dir_for_extract, &version_for_manifest, &new_entries)?;
                let existing_manifest = read_existing_portable_manifest(&install_dir_for_extract);
                let _ = fs::remove_file(&zip_path);
                Ok::<_, String>(compute_portable_swap_plan(&existing_manifest, &new_entries))
            })
            .await
            .map_err(|error| format!("Portable update extraction failed: {error}"))??;

            let stage_dir = PortableStageDir::new(stage_temp.keep());
            let (result, completion) = tokio::sync::oneshot::channel();
            crate::request_app_shutdown(
                &app_handle,
                None,
                Some(UpdateAtExit {
                    payload: Some(UpdateAtExitPayload::WindowsPortable {
                        install_dir,
                        stage_dir,
                        payload_dir,
                        entries_to_replace,
                        entries_to_install,
                    }),
                    restart_after_apply: false,
                    result,
                    _operation: operation,
                }),
            );
            completion
                .await
                .map_err(|_| "Firelink could not safely finish shutdown for the update.".to_string())?
        }
        _ => Err("In-app update installation is not supported for this installation.".to_string()),
    }
}

#[tauri::command]
pub async fn download_package_update(
    caller: tauri::WebviewWindow,
    app_handle: tauri::AppHandle,
    version: String,
    proxy: Option<String>,
) -> Result<DownloadedUpdatePackage, String> {
    crate::properties_window::ensure_main_window(&caller)?;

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
    let sha256 = download_verified_release_asset(
        &app_handle,
        &clean_version,
        &file_name,
        &path,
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
    let mut file = File::open(path)
        .map_err(|error| format!("Failed to open the downloaded update package: {error}"))?;
    let mut hash = Sha256::new();
    let mut reader = (&mut file).take(MAX_UPDATE_BYTES + 1);
    let mut buffer = [0; 64 * 1024];
    loop {
        let count = reader
            .read(&mut buffer)
            .map_err(|error| format!("Failed to read the downloaded update package: {error}"))?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    if sha256_hex(hash) != expected {
        return Err("Downloaded update package has changed. Download it again.".to_string());
    }
    Ok(())
}

fn sha256_hex(hash: Sha256) -> String {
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
            detect_linux_capability_for_appimage(None, Some(UpdatePackageKind::LinuxDeb)),
            UpdateInstallCapability::PackageDownload {
                package_kind: UpdatePackageKind::LinuxDeb
            }
        );
        assert_eq!(
            detect_linux_capability_for_appimage(None, None),
            UpdateInstallCapability::ManualOnly {
                reason: UpdateManualReason::LinuxSystemPackage
            }
        );

        let temp_dir = tempfile::tempdir().expect("tempdir");
        let appimage = temp_dir.path().join("Firelink.AppImage");
        fs::write(&appimage, b"appimage").expect("write appimage");
        assert_eq!(
            detect_linux_capability_for_appimage(
                Some(appimage.as_os_str()),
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

    #[test]
    fn appimage_replacement_preserves_the_previous_image_on_rejection() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("Firelink.AppImage");
        let original = b"\x7fELF0000AI\x02old";
        let replacement = b"\x7fELF0000AI\x02new";
        fs::write(&path, original).unwrap();
        assert!(replace_appimage_file(&path, b"bad payload").is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        replace_appimage_file(&path, replacement).unwrap();
        assert_eq!(fs::read(&path).unwrap(), replacement);
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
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

    #[test]
    fn portable_zip_extraction_validates_entries_and_rejects_reserved_or_traversal_paths() {
        let dir = tempfile::tempdir().expect("tempdir");
        let valid_zip = dir.path().join("valid.zip");
        write_test_zip(
            &valid_zip,
            &[
                ("firelink.exe", b"exe-bytes"),
                ("portable.flag", b"portable"),
                ("binaries/aria2c.exe", b"aria2"),
            ],
        );
        let extract_valid = dir.path().join("valid_out");
        let top_level = extract_portable_zip_safely(&valid_zip, &extract_valid).expect("valid zip");
        assert_eq!(
            top_level,
            vec!["binaries".to_string(), "firelink.exe".to_string(), "portable.flag".to_string()]
        );

        let traversal_zip = dir.path().join("traversal.zip");
        write_test_zip(
            &traversal_zip,
            &[
                ("../evil.txt", b"bad"),
                ("firelink.exe", b"exe"),
                ("portable.flag", b"portable"),
            ],
        );
        assert!(extract_portable_zip_safely(&traversal_zip, &dir.path().join("t_out")).is_err());

        let data_zip = dir.path().join("data.zip");
        write_test_zip(
            &data_zip,
            &[
                ("data/firelink.db", b"overwrite"),
                ("firelink.exe", b"exe"),
                ("portable.flag", b"portable"),
            ],
        );
        assert!(extract_portable_zip_safely(&data_zip, &dir.path().join("d_out")).is_err());

        let missing_marker_zip = dir.path().join("missing_marker.zip");
        write_test_zip(&missing_marker_zip, &[("firelink.exe", b"exe")]);
        assert!(extract_portable_zip_safely(&missing_marker_zip, &dir.path().join("m_out")).is_err());
    }

    #[test]
    fn portable_swap_plan_is_manifest_scoped_and_excludes_data_and_unrelated_files() {
        let existing = vec![
            "old-dll.dll".to_string(),
            "data".to_string(),
            "../escape".to_string(),
            "firelink.exe".to_string(),
        ];
        let new_entries = vec![
            "binaries".to_string(),
            "firelink.exe".to_string(),
            "portable.flag".to_string(),
        ];
        let (to_replace, to_install) = compute_portable_swap_plan(&existing, &new_entries);
        assert_eq!(
            to_replace,
            vec![
                ".firelink-portable-manifest.json".to_string(),
                "binaries".to_string(),
                "firelink.exe".to_string(),
                "old-dll.dll".to_string(),
                "portable.flag".to_string(),
            ]
        );
        assert_eq!(
            to_install,
            vec![
                ".firelink-portable-manifest.json".to_string(),
                "binaries".to_string(),
                "firelink.exe".to_string(),
                "portable.flag".to_string(),
            ]
        );
        assert!(!to_replace.iter().any(|item| item.eq_ignore_ascii_case("data")));
        assert!(!to_replace.iter().any(|item| item.contains("..")));

        let manifest_dir = tempfile::tempdir().expect("tempdir");
        write_portable_manifest(manifest_dir.path(), "1.6.0", &new_entries).expect("write manifest");
        assert_eq!(read_existing_portable_manifest(manifest_dir.path()), new_entries);

        let script = build_portable_swap_script(
            4242,
            Path::new(r"C:\Users\O'Connor\Firelink"),
            Path::new(r"C:\Users\O'Connor\Firelink\.firelink-update-stage-1"),
            Path::new(r"C:\Users\O'Connor\Firelink\.firelink-update-stage-1\payload"),
            Path::new(r"C:\Users\O'Connor\Firelink\.firelink-update-backup-4242"),
            &to_replace,
            &to_install,
        );
        assert!(script.contains("C:\\Users\\O''Connor\\Firelink"));
        assert!(script.contains("$targetPid = 4242"));
        assert!(script.contains("$proc.ProcessName -ne 'firelink'"));
        assert!(script.contains("old-dll.dll"));
        assert!(script.contains("catch {"));
        assert!(script.contains("Start-Process -FilePath $newExe"));
        assert!(!script.contains("Get-ChildItem $installDir"));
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
}
