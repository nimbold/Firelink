//! Installer for the optional, separately distributed NZBGet executable.
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tauri::{Manager, Wry};
use tokio::io::AsyncWriteExt;

const RELEASES: &str = "https://github.com/nimbold/Firelink/releases/download/";
const MAX_ARCHIVE_BYTES: u64 = 32 * 1024 * 1024;
static MANIFEST: std::sync::LazyLock<Manifest> = std::sync::LazyLock::new(|| {
    serde_json::from_str(include_str!("../../nzbget-engine.lock.json"))
        .expect("invalid NZBGet engine manifest")
});

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: String,
    targets: BTreeMap<String, Payload>,
    #[serde(default)]
    archive_bytes: BTreeMap<String, u64>,
}

type Payload = BTreeMap<String, Entry>;

#[derive(Clone, Deserialize)]
struct Entry {
    bytes: u64,
    sha256: String,
}

#[derive(Deserialize)]
struct SignedChannel {
    manifest: String,
    signature: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EngineStatus {
    version: String,
    state: &'static str,
    archive_bytes: u64,
    installed_bytes: u64,
    portable: bool,
    update: Option<(String, u64)>,
}

fn version_number(value: &str) -> Result<(u32, u32, u32), String> {
    let parts: Vec<_> = value.split('.').collect();
    if !(2..=3).contains(&parts.len())
        || parts.iter().any(|s| {
            s.is_empty()
                || !s.bytes().all(|b| b.is_ascii_digit())
                || (s.len() > 1 && s.starts_with('0'))
        })
    {
        return Err("Invalid NZBGet version.".into());
    }
    let number = |s: &str| {
        s.parse::<u32>()
            .map_err(|_| "Invalid NZBGet version.".to_owned())
    };
    Ok((
        number(parts[0])?,
        number(parts[1])?,
        number(parts.get(2).unwrap_or(&"0"))?,
    ))
}

impl Manifest {
    fn payload(&self, target: &str) -> Result<&Payload, String> {
        let baseline = MANIFEST
            .targets
            .get(target)
            .ok_or("NZBGet is unavailable for this platform.")?;
        let files = self.targets.get(target).ok_or("Missing NZBGet platform.")?;
        if !files.keys().eq(baseline.keys())
            || files.values().any(|file| {
                !(1..=MAX_ARCHIVE_BYTES).contains(&file.bytes)
                    || file.sha256.len() != 64
                    || !file.sha256.bytes().all(|b| b.is_ascii_hexdigit())
            })
            || !(1..=MAX_ARCHIVE_BYTES).contains(self.archive_bytes.get(target).unwrap_or(&0))
        {
            return Err("Invalid NZBGet package inventory.".into());
        }
        Ok(files)
    }
}

fn decode_channel(bytes: &[u8], key: &str) -> Result<Manifest, String> {
    let signed: SignedChannel =
        serde_json::from_slice(bytes).map_err(|_| "Invalid NZBGet update channel.")?;
    let key = crate::updater::decode_tauri_signature_text(key)?;
    let signature = crate::updater::decode_tauri_signature_text(&signed.signature)?;
    let invalid = |_| "Invalid NZBGet update signature.".to_owned();
    let key = minisign_verify::PublicKey::decode(&key).map_err(invalid)?;
    let signature = minisign_verify::Signature::decode(&signature).map_err(invalid)?;
    key.verify(signed.manifest.as_bytes(), &signature, false)
        .map_err(invalid)?;
    let value: serde_json::Value =
        serde_json::from_str(&signed.manifest).map_err(|_| "Invalid NZBGet update.")?;
    if value["kind"] != "firelink-nzbget-v1" {
        return Err("Wrong update channel.".into());
    }
    let manifest: Manifest =
        serde_json::from_value(value).map_err(|_| "Invalid NZBGet manifest.")?;
    version_number(&manifest.version)?;
    manifest.payload(&crate::platform::target_triple())?;
    Ok(manifest)
}

fn root(app: &tauri::AppHandle<Wry>) -> PathBuf {
    app.state::<crate::AppState>()
        .storage_layout
        .data_dir()
        .join("optional-engines")
        .join("nzbget")
}

fn active(app: &tauri::AppHandle<Wry>, target: &str) -> Result<Manifest, String> {
    let file = root(app).join(format!("{target}.json"));
    match fs::symlink_metadata(&file) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(MANIFEST.clone()),
        Ok(metadata)
            if metadata.is_file()
                && metadata.len() <= 65536
                && !crate::path_has_symlink_component(&file) =>
        {
            let manifest = decode_channel(
                &fs::read(file).map_err(|e| e.to_string())?,
                &crate::updater::read_updater_pubkey(app).ok_or("Missing update key.")?,
            )?;
            if version_number(&manifest.version)? > version_number(&MANIFEST.version)? {
                Ok(manifest)
            } else {
                Ok(MANIFEST.clone())
            }
        }
        _ => Err("The NZBGet installation record is unreadable.".into()),
    }
}

fn nzbget_http_client_with_bypass(
    proxy: Option<&str>,
    proxy_bypass: &str,
    timeout: std::time::Duration,
) -> Result<reqwest::Client, String> {
    crate::ensure_reqwest_crypto_provider();
    crate::network::NetworkRoute::from_proxy(proxy)
        .configure_reqwest_with_bypass(
            reqwest::Client::builder()
                .user_agent("Firelink")
                .https_only(true)
                .connect_timeout(std::time::Duration::from_secs(15))
                .read_timeout(std::time::Duration::from_secs(30))
                .timeout(timeout),
            proxy_bypass,
        )?
        .build()
        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))
}

async fn channel(
    app: &tauri::AppHandle<Wry>,
    proxy: Option<&str>,
) -> Result<(Manifest, Vec<u8>), String> {
    let url = format!("{RELEASES}nzbget-v26.3/nzbget-channel.json");
    let proxy_bypass = crate::network::load_proxy_bypass(app).await;
    let effective_proxy =
        crate::network::apply_proxy_bypass_for_url(proxy.map(str::to_string), &url, &proxy_bypass);
    // Stable discovery asset. A separate signature covers the version, target,
    // inventory and download size. Never trust an asset-provided executable URL.
    let mut response = nzbget_http_client_with_bypass(
        effective_proxy.as_deref(),
        &proxy_bypass,
        std::time::Duration::from_secs(20),
    )?
        .get(&url)
        .send()
        .await
        .map_err(|_| "Could not check for NZBGet updates.")?;
    if !response.status().is_success() {
        return Err(format!(
            "NZBGet update service unavailable ({}).",
            response.status().as_u16()
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Interrupted NZBGet update check.")?
    {
        if bytes.len() + chunk.len() > 65536 {
            return Err("Oversized NZBGet update manifest.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let manifest = decode_channel(
        &bytes,
        &crate::updater::read_updater_pubkey(app).ok_or("Missing update key.")?,
    )?;
    Ok((manifest, bytes))
}

pub(crate) async fn installed_engine(app: &tauri::AppHandle<Wry>) -> Result<PathBuf, String> {
    let target = crate::platform::target_triple();
    let manifest = active(app, &target)?;
    let dir = root(app).join(&manifest.version).join(&target);
    let files = manifest.payload(&target)?.clone();
    tokio::task::spawn_blocking(move || {
        verify_directory(&dir, &files)
            .map_err(|_| "Install or repair NZBGet in Engine settings.".to_owned())?;
        Ok(dir)
    })
    .await
    .map_err(|e| e.to_string())?
}

// A portable installation may share a user-writable directory. Refuse to
// modify it if another application has placed unrelated content there.
fn managed_files(dir: &Path, files: &Payload) -> io::Result<Vec<PathBuf>> {
    if crate::path_has_symlink_component(dir) || !fs::symlink_metadata(dir)?.is_dir() {
        return Err(invalid("Invalid NZBGet directory"));
    }
    fs::read_dir(dir)?
        .map(|entry| {
            let entry = entry?;
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path)?;
            if !entry
                .file_name()
                .to_str()
                .is_some_and(|name| files.contains_key(name))
                || !metadata.is_file()
                || crate::metadata_is_link_or_reparse(&metadata)
            {
                return Err(invalid(
                    "Move unrelated files out of the NZBGet installation before continuing.",
                ));
            }
            Ok(path)
        })
        .collect()
}

fn remove_payload(dir: &Path, files: &Payload) -> io::Result<()> {
    if !dir.try_exists()? {
        return Ok(());
    }
    for file in managed_files(dir, files)? {
        fs::remove_file(file)?;
    }
    fs::remove_dir(dir)
}

fn validate_engine_action(
    action: &str,
    version: &str,
    expected: Option<&str>,
    has_archive: bool,
) -> Result<(), String> {
    match action {
        "status" | "check" => Ok(()),
        "remove" | "install" | "repair" | "update" | "offline" => {
            if expected != Some(version) || (action == "offline") != has_archive {
                return Err("Review the selected NZBGet version again.".into());
            }
            Ok(())
        }
        _ => Err("Unknown NZBGet operation.".into()),
    }
}

pub(crate) async fn manage(
    app: &tauri::AppHandle<Wry>,
    action: &str,
    archive: Option<PathBuf>,
    expected: Option<String>,
    proxy: Option<&str>,
) -> Result<EngineStatus, String> {
    let target = crate::platform::target_triple();
    // A damaged record must never authorize execution. Offer the pinned
    // baseline for explicit recovery without trusting paths from that record.
    let (mut manifest, recovering) = match active(app, &target) {
        Ok(manifest) => (manifest, false),
        Err(_) if matches!(action, "status" | "repair" | "offline") => (MANIFEST.clone(), true),
        Err(error) => return Err(error),
    };
    let mut update = None;
    let mut signed = None;
    if matches!(action, "check" | "update") {
        let (candidate, bytes) = channel(app, proxy).await?;
        if version_number(&candidate.version)? > version_number(&manifest.version)? {
            update = Some((candidate.version.clone(), candidate.archive_bytes[&target]));
            if action == "update" {
                manifest = candidate;
                signed = Some(bytes);
                update = None;
            }
        }
        if action == "update" && signed.is_none() {
            return Err("No newer NZBGet update is available.".into());
        }
    }
    validate_engine_action(
        action,
        &manifest.version,
        expected.as_deref(),
        archive.is_some(),
    )?;
    let files = manifest.payload(&target)?.clone();
    let dir = root(app).join(&manifest.version).join(&target);
    match action {
        "status" | "check" => (),
        "remove" => {
            remove_payload(&dir, &files).map_err(|e| e.to_string())?;
        }
        "install" | "repair" | "update" | "offline" => {
            install(app, &dir, &target, &manifest, archive, proxy).await?;
            if recovering {
                let record = root(app).join(format!("{target}.json"));
                if crate::path_has_symlink_component(&record)
                    || !fs::symlink_metadata(&record).is_ok_and(|meta| meta.is_file())
                {
                    return Err("Invalid NZBGet installation record path.".into());
                }
                fs::remove_file(record).map_err(|e| e.to_string())?;
            }
            if let Some(bytes) = signed {
                let previous = active(app, &target)?;
                crate::platform::atomic_write_replace(
                    &root(app).join(format!("{target}.json")),
                    &bytes,
                )
                .await
                .map_err(|e| e.to_string())?;
                let old = root(app).join(&previous.version).join(&target);
                if let Err(error) = remove_payload(&old, previous.payload(&target)?) {
                    log::warn!("Unable to clean up the previous NZBGet installation: {error}");
                }
            }
        }
        _ => return Err("Unknown NZBGet operation.".into()),
    }
    let state = if recovering && action == "status" {
        "damaged"
    } else if !dir.try_exists().map_err(|e| e.to_string())? {
        "missing"
    } else if installed_engine(app).await.is_ok() {
        "ready"
    } else {
        "damaged"
    };
    Ok(EngineStatus {
        version: manifest.version,
        state,
        archive_bytes: manifest.archive_bytes[&target],
        installed_bytes: files.values().map(|file| file.bytes).sum(),
        portable: app.state::<crate::AppState>().storage_layout.is_portable(),
        update,
    })
}

async fn install(
    app: &tauri::AppHandle<Wry>,
    dir: &Path,
    target: &str,
    manifest: &Manifest,
    offline: Option<PathBuf>,
    proxy: Option<&str>,
) -> Result<(), String> {
    let payload = manifest.payload(target)?.clone();
    if crate::path_has_symlink_component(dir) {
        return Err("Invalid NZBGet installation path.".into());
    }
    let parent = dir.parent().ok_or("Missing NZBGet installation parent")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    if crate::path_has_symlink_component(parent) || !parent.starts_with(root(app)) {
        return Err("The NZBGet installation path contains a symbolic link.".into());
    }
    let work = tempfile::Builder::new()
        .prefix(".nzbget-install-")
        .tempdir_in(parent)
        .map_err(|e| e.to_string())?;
    let archive = work.path().join("engine.zip");
    let asset = format!("nzbget-{}-{target}.zip", manifest.version);
    #[cfg(debug_assertions)]
    let offline = offline.or_else(|| {
        std::env::var_os("FIRELINK_NZBGET_PACKAGE_DIR").map(|dir| PathBuf::from(dir).join(&asset))
    });
    if let Some(package) = offline {
        let metadata = fs::symlink_metadata(&package).map_err(|e| e.to_string())?;
        if !package.is_absolute()
            || !metadata.is_file()
            || crate::metadata_is_link_or_reparse(&metadata)
            || metadata.len() > MAX_ARCHIVE_BYTES
        {
            return Err("Choose a local NZBGet ZIP up to 32 MiB.".into());
        }
        use tokio::io::AsyncReadExt;
        let mut input = tokio::fs::File::open(package)
            .await
            .map_err(|e| e.to_string())?
            .take(MAX_ARCHIVE_BYTES + 1);
        let mut output = tokio::fs::File::create(&archive)
            .await
            .map_err(|e| e.to_string())?;
        if tokio::io::copy(&mut input, &mut output)
            .await
            .map_err(|e| e.to_string())?
            > MAX_ARCHIVE_BYTES
        {
            return Err("NZBGet package is too large.".into());
        }
        output.flush().await.map_err(|e| e.to_string())?;
    } else {
        let url = format!("{RELEASES}nzbget-v{}/{asset}", manifest.version);
        let proxy_bypass = crate::network::load_proxy_bypass(app).await;
        let effective_proxy = crate::network::apply_proxy_bypass_for_url(
            proxy.map(str::to_string),
            &url,
            &proxy_bypass,
        );
        fetch_archive(&url, &archive, effective_proxy.as_deref(), &proxy_bypass).await?;
    }
    install_payload(work, dir, payload).await
}

async fn install_payload(
    work: tempfile::TempDir,
    dir: &Path,
    payload: Payload,
) -> Result<(), String> {
    // A blocking worker can outlive a cancelled command and its CONFIG_GATE
    // guard. Give it only the private staging tree. Only the live caller may
    // replace the installed engine, without yielding during promotion.
    let staged = tokio::task::spawn_blocking(move || {
        let payload_dir = work.path().join("payload");
        fs::create_dir(&payload_dir)?;
        unpack_verified(&work.path().join("engine.zip"), &payload_dir, &payload)?;
        verify_directory(&payload_dir, &payload)?;
        Ok((work, payload_dir, payload))
    })
    .await
    .map_err(|e| e.to_string())?;
    staged
        .and_then(|(_work, path, files)| promote_directory(&path, dir, &files))
        .map_err(|error| format!("Unable to install the NZBGet engine: {error}"))
}

async fn fetch_archive(
    url: &str,
    destination: &Path,
    proxy: Option<&str>,
    proxy_bypass: &str,
) -> Result<(), String> {
    let client =
        nzbget_http_client_with_bypass(proxy, proxy_bypass, std::time::Duration::from_secs(90))?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "Unable to download the NZBGet engine.")?
        .error_for_status()
        .map_err(|error| {
            format!(
                "The optional NZBGet engine download is unavailable ({}).",
                error.status().map_or(0, |status| status.as_u16())
            )
        })?;
    if response
        .content_length()
        .is_some_and(|length| length > MAX_ARCHIVE_BYTES)
    {
        return Err("The NZBGet engine archive exceeds its size limit.".into());
    }
    let mut output = tokio::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(destination)
        .await
        .map_err(|error| error.to_string())?;
    let mut written = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "The NZBGet engine download was interrupted.")?
    {
        written += chunk.len() as u64;
        if written > MAX_ARCHIVE_BYTES {
            return Err("The NZBGet engine archive exceeds its size limit.".into());
        }
        output
            .write_all(&chunk)
            .await
            .map_err(|error| error.to_string())?;
    }
    output.sync_all().await.map_err(|error| error.to_string())
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn unpack_verified(archive: &Path, dir: &Path, payload: &Payload) -> io::Result<()> {
    let mut archive = crate::updater::open_update_zip(
        File::open(archive)?,
        payload.len()..=payload.len(),
        payload.values().map(|entry| entry.bytes).sum(),
    )?;
    for (name, expected) in payload {
        let mut entry = archive.get_by_raw_name(name.as_bytes())?;
        if entry.name()? != name.as_str()
            || !entry.is_file()
            || entry.is_symlink()
            || entry.size() != expected.bytes
        {
            return Err(invalid("invalid NZBGet archive entry"));
        }
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            let executable = matches!(name.as_str(), "nzbget" | "unrar" | "7za");
            options.mode(if executable { 0o700 } else { 0o600 });
        }
        let mut output = options.open(dir.join(name))?;
        // The archive header is untrusted. Bound actual decompression too.
        let written = io::copy(&mut entry.by_ref().take(expected.bytes + 1), &mut output)?;
        if written != expected.bytes {
            return Err(invalid("incorrect NZBGet entry size"));
        }
        output.flush()?;
        output.sync_all()?;
    }
    Ok(())
}

fn verify_directory(dir: &Path, payload: &Payload) -> io::Result<()> {
    if crate::path_has_symlink_component(dir) || !fs::symlink_metadata(dir)?.is_dir() {
        return Err(invalid("invalid NZBGet installation directory"));
    }
    if fs::read_dir(dir)?.count() != payload.len() {
        return Err(invalid("unexpected NZBGet installation entries"));
    }
    for (name, expected) in payload {
        let path = dir.join(name);
        let metadata = fs::symlink_metadata(&path)?;
        if !metadata.is_file()
            || crate::metadata_is_link_or_reparse(&metadata)
            || metadata.len() != expected.bytes
        {
            return Err(invalid("invalid NZBGet installation file"));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if matches!(name.as_str(), "nzbget" | "unrar" | "7za")
                && metadata.permissions().mode() & 0o100 == 0
            {
                return Err(invalid("NZBGet installation lost executable permissions"));
            }
        }
        let mut hasher = Sha256::new();
        let mut reader = File::open(path)?.take(expected.bytes + 1);
        let mut buffer = [0; 32 * 1024];
        loop {
            let count = reader.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            hasher.update(&buffer[..count]);
        }
        if crate::updater::sha256_hex(hasher) != expected.sha256 {
            return Err(invalid("NZBGet installation failed its SHA-256 check"));
        }
    }
    Ok(())
}

fn promote_directory(staged: &Path, target: &Path, files: &Payload) -> io::Result<()> {
    let backup = target.with_extension(format!("replaced-{}", uuid::Uuid::new_v4()));
    let had_previous = match fs::symlink_metadata(target) {
        Ok(metadata) => {
            if !metadata.is_dir() || crate::metadata_is_link_or_reparse(&metadata) {
                return Err(invalid("invalid previous NZBGet installation"));
            }
            managed_files(target, files)?;
            fs::rename(target, &backup)?;
            true
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => return Err(error),
    };
    if let Err(error) = fs::rename(staged, target) {
        if had_previous {
            fs::rename(backup, target)?;
        }
        return Err(error);
    }
    if had_previous {
        remove_payload(&backup, files)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_test_package(archive: &Path) -> Payload {
        let mut writer = zip::ZipWriter::new(File::create(archive).unwrap());
        writer
            .start_file("engine", zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(b"ok").unwrap();
        drop(writer.finish().unwrap());
        Payload::from([(
            "engine".into(),
            Entry {
                bytes: 2,
                sha256: crate::updater::sha256_hex(Sha256::new_with_prefix(b"ok")),
            },
        )])
    }

    #[test]
    fn engine_mutations_require_the_reviewed_version_and_archive_kind() {
        for action in ["remove", "install", "repair", "update", "offline"] {
            let offline = action == "offline";
            assert!(validate_engine_action(action, "26.4", None, offline).is_err());
            assert!(validate_engine_action(action, "26.4", Some("26.3"), offline).is_err());
            assert!(validate_engine_action(action, "26.4", Some("26.4"), !offline).is_err());
            assert!(validate_engine_action(action, "26.4", Some("26.4"), offline).is_ok());
        }
    }

    #[test]
    fn cancelled_install_cannot_replace_a_newer_engine() {
        let root = tempfile::tempdir().unwrap();
        let parent = root.path().canonicalize().unwrap();
        let work = tempfile::tempdir_in(&parent).unwrap();
        let payload = write_test_package(&work.path().join("engine.zip"));
        let target = parent.join("installed");
        let runtime = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .build()
            .unwrap();
        // Queue extraction behind a barrier. Drop the caller while the job
        // is pending, then let a newer installation take its place.
        let (release, wait) = std::sync::mpsc::channel();
        let barrier = runtime.spawn_blocking(move || wait.recv().unwrap());
        runtime.block_on(async {
            let mut install = Box::pin(install_payload(work, &target, payload));
            assert!(futures_util::poll!(&mut install).is_pending());
            drop(install);
            fs::create_dir(&target).unwrap();
            fs::write(target.join("engine"), b"newer").unwrap();
            release.send(()).unwrap();
            barrier.await.unwrap();
            tokio::task::spawn_blocking(|| ()).await.unwrap();
        });
        assert_eq!(fs::read(target.join("engine")).unwrap(), b"newer");
        assert_eq!(fs::read_dir(parent).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn live_install_promotes_verified_payload_and_cleans_up_staging() {
        let root = tempfile::tempdir().unwrap();
        let parent = root.path().canonicalize().unwrap();
        let target = parent.join("installed");
        let work = tempfile::tempdir_in(&parent).unwrap();
        let payload = write_test_package(&work.path().join("engine.zip"));
        install_payload(work, &target, payload).await.unwrap();
        assert_eq!(fs::read(target.join("engine")).unwrap(), b"ok");
        assert_eq!(fs::read_dir(parent).unwrap().count(), 1);
    }

    #[test]
    fn rejects_disagreeing_zip_names_before_writing_payload() {
        let root = tempfile::tempdir().unwrap();
        let archive = root.path().join("package.zip");
        let payload = write_test_package(&archive);
        let good = root.path().join("good");
        fs::create_dir(&good).unwrap();
        unpack_verified(&archive, &good, &payload).unwrap();
        assert_eq!(fs::read(good.join("engine")).unwrap(), b"ok");

        let mut bytes = fs::read(&archive).unwrap();
        let local_name = bytes.windows(6).position(|name| name == b"engine").unwrap();
        bytes[local_name] = b'X';
        fs::write(&archive, bytes).unwrap();
        let bad = root.path().join("bad");
        fs::create_dir(&bad).unwrap();
        assert!(unpack_verified(&archive, &bad, &payload).is_err());
        assert_eq!(fs::read_dir(bad).unwrap().count(), 0);
    }

    #[test]
    fn http_client_respects_direct_and_configured_proxies() {
        let timeout = std::time::Duration::from_secs(5);
        assert!(nzbget_http_client_with_bypass(None, "", timeout).is_ok());
        assert!(nzbget_http_client_with_bypass(Some("none"), "", timeout).is_ok());
        assert!(nzbget_http_client_with_bypass(Some("http://127.0.0.1:8080"), "", timeout).is_ok());
        assert!(
            nzbget_http_client_with_bypass(
                Some("http://127.0.0.1:8080"),
                "github.com,*.githubusercontent.com",
                timeout
            )
            .is_ok()
        );
        assert!(nzbget_http_client_with_bypass(Some("socks5://127.0.0.1:1080"), "", timeout).is_ok());
        assert!(nzbget_http_client_with_bypass(Some("not-a-valid-proxy://["), "", timeout).is_err());
    }

    #[test]
    fn versions_are_numeric_and_never_filesystem_paths() {
        assert!(version_number("26.10").unwrap() > version_number("26.9.1").unwrap());
        for bad in [
            "../26.4",
            "26.4/../bad",
            "26.004",
            "26.4-beta",
            "1",
            "26.4.1.1",
        ] {
            assert!(version_number(bad).is_err());
        }
    }

    #[test]
    fn package_operations_preserve_unrelated_files_and_reject_extra_inventory() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let target = crate::platform::target_triple();
        let mut manifest = MANIFEST.clone();
        let files = manifest.payload(&target).unwrap();
        let dir = root.join("installed");
        let stage = root.join("stage");
        fs::create_dir(&dir).unwrap();
        fs::create_dir(&stage).unwrap();
        let known = dir.join(files.keys().next().unwrap());
        fs::write(&known, b"original").unwrap();
        fs::write(dir.join("notes"), b"mine").unwrap();
        assert!(remove_payload(&dir, files).is_err());
        assert!(promote_directory(&stage, &dir, files).is_err());
        assert_eq!(fs::read(&known).unwrap(), b"original");
        assert_eq!(fs::read(dir.join("notes")).unwrap(), b"mine");
        fs::remove_file(dir.join("notes")).unwrap();
        assert!(promote_directory(&root.join("missing"), &dir, files).is_err());
        assert_eq!(fs::read(&known).unwrap(), b"original");
        remove_payload(&dir, files).unwrap();
        assert!(!dir.exists());
        manifest.targets.get_mut(&target).unwrap().insert(
            "../other".into(),
            Entry {
                bytes: 1,
                sha256: "a".repeat(64),
            },
        );
        assert!(manifest.payload(&target).is_err());
    }

    #[test]
    #[ignore = "requires a test-signed channel and matching public key"]
    fn validates_signed_channel_and_rejects_modified_inventory() {
        let bytes = fs::read(std::env::var_os("FIRELINK_TEST_NZBGET_CHANNEL").unwrap()).unwrap();
        let key =
            fs::read_to_string(std::env::var_os("FIRELINK_TEST_NZBGET_KEY").unwrap()).unwrap();
        let manifest = decode_channel(&bytes, &key).unwrap();
        assert_eq!(manifest.version, MANIFEST.version);
        let mut changed: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        changed["manifest"] = format!("{} ", changed["manifest"].as_str().unwrap()).into();
        assert!(decode_channel(&serde_json::to_vec(&changed).unwrap(), &key).is_err());
    }

    #[test]
    #[ignore = "requires the locally packed three-target ZIPs in FIRELINK_TEST_NZBGET_PACKAGES"]
    fn validates_all_release_payloads_and_starts_the_native_binary() {
        let packages = PathBuf::from(std::env::var_os("FIRELINK_TEST_NZBGET_PACKAGES").unwrap());
        for (target, payload) in &MANIFEST.targets {
            let root = tempfile::tempdir().unwrap();
            let archive = packages.join(format!("nzbget-{}-{target}.zip", MANIFEST.version));
            let dir = root.path().canonicalize().unwrap();
            unpack_verified(&archive, &dir, payload).unwrap();
            verify_directory(&dir, payload).unwrap();
            if *target == crate::platform::target_triple() {
                let binary = root
                    .path()
                    .join(format!("nzbget{}", crate::platform::executable_suffix()));
                let result = std::process::Command::new(binary)
                    .arg("-v")
                    .output()
                    .unwrap();
                assert!(result.status.success(), "{:?}", result);
                assert!(String::from_utf8_lossy(&result.stdout).contains(&MANIFEST.version));
            }
            fs::write(root.path().join("cacert.pem"), b"corrupt").unwrap();
            assert!(verify_directory(&dir, payload).is_err());
        }
    }
}
