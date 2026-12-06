use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::Write;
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

struct PendingUpdateEntry {
    update: Update,
}

#[derive(Default)]
pub struct PendingAppUpdateState {
    pending: tokio::sync::Mutex<Option<PendingUpdateEntry>>,
    downloaded_package: Mutex<Option<PathBuf>>,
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
fn detect_windows_capability_for_portable(
    is_portable: bool,
    exe_path: Option<&Path>,
) -> UpdateInstallCapability {
    let portable_dir = exe_path
        .and_then(Path::parent)
        .filter(|_| is_portable || exe_path.and_then(Path::parent).is_some_and(|p| p.join(crate::storage::PORTABLE_MARKER).is_file()));

    if let Some(dir) = portable_dir {
        if is_dir_writable(dir) {
            return UpdateInstallCapability::PortableAutoUpdate;
        }
        return UpdateInstallCapability::ManualOnly {
            reason: UpdateManualReason::ReadOnlyInstallLocation,
        };
    }
    UpdateInstallCapability::SelfUpdate
}

#[cfg(any(target_os = "linux", test))]
fn parse_linux_os_release_package_kind(os_release: &str) -> Option<UpdatePackageKind> {
    let lower = os_release.to_ascii_lowercase();
    for line in lower.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("id=") || trimmed.starts_with("id_like=") {
            if trimmed.contains("debian") || trimmed.contains("ubuntu") || trimmed.contains("mint") {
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
        return detect_linux_capability_for_appimage(
            appimage_env.as_deref(),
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

fn verify_signed_sha256sums(
    sums_bytes: &[u8],
    sig_text: &str,
    pubkey_b64: &str,
) -> Result<HashMap<String, String>, String> {
    let pk = minisign_verify::PublicKey::from_base64(pubkey_b64.trim())
        .map_err(|error| format!("Invalid updater public key: {error}"))?;
    let sig = minisign_verify::Signature::decode(sig_text.trim())
        .map_err(|error| format!("Invalid SHA256SUMS signature: {error}"))?;
    pk.verify(sums_bytes, &sig, false)
        .map_err(|error| format!("SHA256SUMS signature verification failed: {error}"))?;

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
            map.insert(file_name.to_string(), hash.to_ascii_lowercase());
        }
    }
    Ok(map)
}

fn sanitize_release_version(version: &str) -> Result<String, String> {
    let clean = version.trim().trim_start_matches(['v', 'V']);
    semver::Version::parse(clean)
        .map(|parsed| parsed.to_string())
        .map_err(|_| format!("Invalid release version '{version}'."))
}

fn release_asset_filename_for_package(version: &str, kind: UpdatePackageKind) -> String {
    match kind {
        UpdatePackageKind::LinuxDeb => format!("Firelink_{version}_Linux-x64.deb"),
        UpdatePackageKind::LinuxRpm => format!("Firelink_{version}_Linux-x64.rpm"),
        UpdatePackageKind::MacOsDmg => format!("Firelink_{version}_macOS-ARM64.dmg"),
    }
}

async fn download_verified_release_asset(
    app_handle: &tauri::AppHandle,
    version: &str,
    asset_name: &str,
    dest_path: &Path,
    proxy: Option<&str>,
) -> Result<(), String> {
    let pubkey = read_updater_pubkey(app_handle)
        .ok_or_else(|| "Updater public key is not configured.".to_string())?;
    let clean_version = sanitize_release_version(version)?;
    let base_url = format!(
        "https://github.com/nimbold/Firelink/releases/download/v{clean_version}"
    );

    crate::ensure_reqwest_crypto_provider();
    let route = crate::network::NetworkRoute::from_proxy(proxy);
    let metadata_client = route
        .configure_reqwest(reqwest::Client::builder().timeout(Duration::from_secs(15)))?
        .build()
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;

    let sums_bytes = metadata_client
        .get(format!("{base_url}/SHA256SUMS"))
        .header("User-Agent", "Firelink")
        .send()
        .await
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?
        .error_for_status()
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?
        .bytes()
        .await
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;

    let sig_text = metadata_client
        .get(format!("{base_url}/SHA256SUMS.sig"))
        .header("User-Agent", "Firelink")
        .send()
        .await
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?
        .error_for_status()
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?
        .text()
        .await
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;

    let checksums = verify_signed_sha256sums(&sums_bytes, &sig_text, &pubkey)?;
    let expected_sha256 = checksums.get(asset_name).cloned().ok_or_else(|| {
        format!("Release checksums do not contain an entry for '{asset_name}'.")
    })?;

    let download_client = route
        .configure_reqwest(reqwest::Client::builder())?
        .build()
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;

    let response = download_client
        .get(format!("{base_url}/{asset_name}"))
        .header("User-Agent", "Firelink")
        .send()
        .await
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?
        .error_for_status()
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;

    let total_bytes = response.content_length();
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to prepare update directory: {error}"))?;
    }
    let tmp_path = dest_path.with_extension("part");
    let _ = fs::remove_file(&tmp_path);

    let mut file = File::create(&tmp_path)
        .map_err(|error| format!("Failed to create temporary update file: {error}"))?;
    let mut hasher = Sha256::new();
    let mut downloaded_bytes: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut stream = response.bytes_stream();

    while let Some(chunk_result) = stream.next().await {
        let chunk = match chunk_result {
            Ok(bytes) => bytes,
            Err(error) => {
                drop(file);
                let _ = fs::remove_file(&tmp_path);
                return Err(crate::redact_sensitive_text(&error.to_string()));
            }
        };
        if let Err(error) = file.write_all(&chunk) {
            drop(file);
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed writing update file: {error}"));
        }
        hasher.update(&chunk);
        downloaded_bytes += chunk.len() as u64;

        let now = Instant::now();
        if now.duration_since(last_emit) >= Duration::from_millis(100)
            || total_bytes.is_some_and(|total| downloaded_bytes >= total)
        {
            last_emit = now;
            let _ = app_handle.emit(
                APP_UPDATE_PROGRESS_EVENT,
                AppUpdateProgressEvent::Downloading {
                    downloaded_bytes,
                    total_bytes,
                },
            );
        }
    }

    if let Err(error) = file.sync_all() {
        drop(file);
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed flushing update file: {error}"));
    }
    drop(file);

    let _ = app_handle.emit(APP_UPDATE_PROGRESS_EVENT, AppUpdateProgressEvent::Verifying);
    let digest = hasher.finalize();
    let actual_sha256: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    if actual_sha256 != expected_sha256 {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Downloaded update checksum mismatch for '{asset_name}'."
        ));
    }

    if dest_path.exists() {
        let _ = fs::remove_file(dest_path);
    }
    fs::rename(&tmp_path, dest_path)
        .map_err(|error| format!("Failed to finalize verified update file: {error}"))?;
    Ok(())
}

#[cfg(any(target_os = "windows", test))]
fn extract_portable_zip_preserving_data(zip_path: &Path, stage_dir: &Path) -> Result<(), String> {
    let file = File::open(zip_path)
        .map_err(|error| format!("Failed to open portable update archive: {error}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("Invalid portable update archive: {error}"))?;

    fs::create_dir_all(stage_dir)
        .map_err(|error| format!("Failed to create portable staging directory: {error}"))?;

    for idx in 0..archive.len() {
        let mut entry = archive
            .by_index(idx)
            .map_err(|error| format!("Failed reading archive entry: {error}"))?;
        let Some(enclosed) = entry.enclosed_name() else {
            return Err("Portable archive contains an unsafe path.".to_string());
        };
        let mut components = enclosed.components();
        let Some(first_component) = components.next() else {
            continue;
        };
        let first_name = first_component.as_os_str().to_string_lossy();
        if first_name.eq_ignore_ascii_case("data")
            || first_name.eq_ignore_ascii_case(crate::storage::PORTABLE_MARKER)
            || first_name.eq_ignore_ascii_case(".firelink-update-staging")
        {
            continue;
        }
        if entry.is_symlink() {
            continue;
        }

        let target_path = stage_dir.join(&enclosed);
        if entry.is_dir() {
            fs::create_dir_all(&target_path)
                .map_err(|error| format!("Failed creating staged directory: {error}"))?;
            continue;
        }

        if let Some(parent) = target_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("Failed creating staged parent directory: {error}"))?;
        }
        let mut out_file = File::create(&target_path)
            .map_err(|error| format!("Failed creating staged file: {error}"))?;
        std::io::copy(&mut entry, &mut out_file)
            .map_err(|error| format!("Failed extracting staged file: {error}"))?;
    }

    if !stage_dir.join("firelink.exe").is_file() {
        return Err("Portable update archive is missing firelink.exe.".to_string());
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn escape_powershell_single_quoted(value: &Path) -> String {
    value.to_string_lossy().replace('\'', "''")
}

#[cfg(target_os = "windows")]
async fn install_windows_portable_update(
    app_handle: &tauri::AppHandle,
    proxy: Option<&str>,
) -> Result<(), String> {
    let exe_path = std::env::current_exe()
        .map_err(|error| format!("Failed to locate running executable: {error}"))?;
    let portable_root = exe_path
        .parent()
        .ok_or_else(|| "Failed to locate portable directory.".to_string())?
        .to_path_buf();

    let latest_version = {
        let updater = build_updater(app_handle, proxy)?;
        let maybe_update = check_with_timeout(&updater).await?;
        maybe_update
            .map(|update| update.version)
            .ok_or_else(|| "No update is currently available.".to_string())?
    };

    let clean_version = sanitize_release_version(&latest_version)?;
    let asset_name = format!("Firelink_{clean_version}_Windows-x64-portable.zip");
    let staging_root = portable_root.join(".firelink-update-staging");
    let _ = fs::remove_dir_all(&staging_root);
    fs::create_dir_all(&staging_root)
        .map_err(|error| format!("Failed to create staging directory: {error}"))?;

    let zip_path = staging_root.join(&asset_name);
    if let Err(error) =
        download_verified_release_asset(app_handle, &clean_version, &asset_name, &zip_path, proxy)
            .await
    {
        let _ = fs::remove_dir_all(&staging_root);
        return Err(error);
    }

    let payload_dir = staging_root.join("payload");
    let zip_for_extract = zip_path.clone();
    let payload_for_extract = payload_dir.clone();
    if let Err(error) = tokio::task::spawn_blocking(move || {
        extract_portable_zip_preserving_data(&zip_for_extract, &payload_for_extract)
    })
    .await
    .map_err(|error| format!("Portable extraction task failed: {error}"))
    .and_then(|res| res)
    {
        let _ = fs::remove_dir_all(&staging_root);
        return Err(error);
    }

    let _ = app_handle.emit(
        APP_UPDATE_PROGRESS_EVENT,
        AppUpdateProgressEvent::PreparingRestart,
    );
    let shutdown_generation = crate::prepare_for_update_shutdown(app_handle, false).await;

    let script_path = staging_root.join("apply-portable-update.ps1");
    let pid = std::process::id();
    let root_esc = escape_powershell_single_quoted(&portable_root);
    let payload_esc = escape_powershell_single_quoted(&payload_dir);
    let staging_esc = escape_powershell_single_quoted(&staging_root);
    let exe_esc = escape_powershell_single_quoted(&portable_root.join("firelink.exe"));

    let ps_script = format!(
        r#"$ErrorActionPreference = 'Stop'
$targetPid = {pid}
for ($i = 0; $i -lt 120; $i++) {{
  if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) {{ break }}
  Start-Sleep -Milliseconds 250
}}
$root = '{root_esc}'
$payload = '{payload_esc}'
$staging = '{staging_esc}'
Get-ChildItem -LiteralPath $root -Force | Where-Object {{
  $_.Name -notin @('data', 'portable.flag', '.firelink-update-staging')
}} | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item -Path (Join-Path $payload '*') -Destination $root -Recurse -Force
Start-Process -FilePath '{exe_esc}' -WorkingDirectory $root
Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
"#
    );

    if let Err(error) = fs::write(&script_path, ps_script) {
        crate::recover_from_failed_update_shutdown(app_handle, shutdown_generation);
        let _ = fs::remove_dir_all(&staging_root);
        return Err(format!("Failed to write portable swap helper: {error}"));
    }

    let _ = app_handle.emit(APP_UPDATE_PROGRESS_EVENT, AppUpdateProgressEvent::Installing);

    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;

    let spawn_result = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(&script_path)
        .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
        .spawn();

    if let Err(error) = spawn_result {
        crate::recover_from_failed_update_shutdown(app_handle, shutdown_generation);
        let _ = fs::remove_dir_all(&staging_root);
        return Err(format!("Failed to launch portable updater helper: {error}"));
    }

    if let Some(generation) = shutdown_generation {
        if let Some(guard) = app_handle.try_state::<crate::Aria2DaemonGuard>() {
            let _ = guard.allow_exit(generation);
        }
    }
    if let Some(app_state) = app_handle.try_state::<crate::AppState>() {
        app_state.queue_manager.notify_aria2_exit_allowed();
        let _ = app_state.extension_server_shutdown.send(true);
    }

    std::process::exit(0);
}

#[tauri::command]
pub async fn install_app_update(
    caller: tauri::WebviewWindow,
    app_handle: tauri::AppHandle,
    proxy: Option<String>,
) -> Result<(), String> {
    crate::properties_window::ensure_main_window(&caller)?;

    let capability = detect_install_capability(&app_handle);
    match capability {
        UpdateInstallCapability::SelfUpdate => {}
        #[cfg(target_os = "windows")]
        UpdateInstallCapability::PortableAutoUpdate => {
            let state = app_handle.state::<PendingAppUpdateState>();
            let _in_progress_guard = InstallInProgressGuard::try_acquire(&state.in_progress)?;
            return install_windows_portable_update(&app_handle, proxy.as_deref()).await;
        }
        _ => {
            return Err(
                "In-app update installation is not supported for this installation.".to_string(),
            );
        }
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
        return Err("Background package download is not applicable for this installation.".to_string());
    };

    let state = app_handle.state::<PendingAppUpdateState>();
    let _in_progress_guard = InstallInProgressGuard::try_acquire(&state.in_progress)?;

    let clean_version = sanitize_release_version(&version)?;
    let file_name = release_asset_filename_for_package(&clean_version, package_kind);

    let dest_dir = app_handle
        .path()
        .download_dir()
        .or_else(|_| app_handle.path().app_cache_dir().map(|dir| dir.join("updates")))
        .map_err(|error| format!("Failed to locate download folder: {error}"))?;
    let dest_path = dest_dir.join(&file_name);

    download_verified_release_asset(
        &app_handle,
        &clean_version,
        &file_name,
        &dest_path,
        proxy.as_deref(),
    )
    .await?;

    *state
        .downloaded_package
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(dest_path);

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
    reveal_only: bool,
) -> Result<(), String> {
    crate::properties_window::ensure_main_window(&caller)?;

    let path = app_handle
        .state::<PendingAppUpdateState>()
        .downloaded_package
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
        .ok_or_else(|| "No verified update package has been downloaded yet.".to_string())?;

    if !path.is_file() {
        return Err("Downloaded update package is no longer available on disk.".to_string());
    }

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
        let exe_path = temp_dir
            .path()
            .join("Firelink.app/Contents/MacOS/firelink");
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
    fn windows_capability_enables_portable_auto_update_when_writable() {
        let temp_dir = tempfile::tempdir().expect("tempdir");
        let exe_path = temp_dir.path().join("firelink.exe");

        assert_eq!(
            detect_windows_capability_for_portable(true, Some(&exe_path)),
            UpdateInstallCapability::PortableAutoUpdate
        );

        assert_eq!(
            detect_windows_capability_for_portable(false, Some(&exe_path)),
            UpdateInstallCapability::SelfUpdate
        );

        fs::write(temp_dir.path().join(crate::storage::PORTABLE_MARKER), b"portable")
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
    fn extract_portable_zip_preserves_data_and_blocks_zip_slip() {
        let temp_dir = tempfile::tempdir().expect("tempdir");
        let zip_path = temp_dir.path().join("portable.zip");
        let stage_dir = temp_dir.path().join("stage");

        {
            let file = File::create(&zip_path).expect("create zip");
            let mut writer = zip::ZipWriter::new(file);
            let options = zip::write::SimpleFileOptions::default();

            writer.start_file("firelink.exe", options).expect("exe");
            writer.write_all(b"new-exe").expect("write exe");

            writer.start_file("data/firelink.sqlite", options).expect("data");
            writer.write_all(b"should-not-overwrite").expect("write data");

            writer.start_file("portable.flag", options).expect("flag");
            writer.write_all(b"portable").expect("write flag");

            writer.finish().expect("finish zip");
        }

        extract_portable_zip_preserving_data(&zip_path, &stage_dir).expect("extract");
        assert_eq!(fs::read(stage_dir.join("firelink.exe")).expect("read"), b"new-exe");
        assert!(!stage_dir.join("data").exists());
        assert!(!stage_dir.join("portable.flag").exists());

        // Verify Zip-Slip is rejected
        let bad_zip = temp_dir.path().join("bad.zip");
        {
            let file = File::create(&bad_zip).expect("create bad zip");
            let mut writer = zip::ZipWriter::new(file);
            let options = zip::write::SimpleFileOptions::default();
            writer.start_file("../escape.txt", options).expect("bad entry");
            writer.write_all(b"evil").expect("write");
            writer.finish().expect("finish");
        }
        let err = extract_portable_zip_preserving_data(&bad_zip, &temp_dir.path().join("bad_stage"))
            .expect_err("zip slip must fail");
        assert!(err.contains("unsafe path"));
    }

    #[test]
    fn verify_signed_sha256sums_rejects_invalid_keys_and_signatures() {
        let err = verify_signed_sha256sums(b"abc  file.deb\n", "bad-sig", "bad-key")
            .expect_err("invalid key must fail");
        assert!(err.contains("Invalid updater public key"));
    }
}
