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
static INSTALL_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static MANIFEST: std::sync::LazyLock<Manifest> = std::sync::LazyLock::new(|| {
    serde_json::from_str(include_str!("../../nzbget-engine.lock.json"))
        .expect("invalid NZBGet engine manifest")
});

#[derive(Deserialize)]
struct Manifest {
    version: String,
    targets: BTreeMap<String, Payload>,
}

type Payload = BTreeMap<String, Entry>;

#[derive(Deserialize)]
struct Entry {
    bytes: u64,
    sha256: String,
}

fn selected_payload() -> Result<(String, &'static Payload), String> {
    let target = crate::platform::target_triple();
    let files = MANIFEST
        .targets
        .get(&target)
        .ok_or_else(|| format!("The optional NZBGet engine is unavailable for {target}."))?;
    Ok((target, files))
}

fn installation_dir(app: &tauri::AppHandle<Wry>, target: &str) -> PathBuf {
    app.state::<crate::AppState>()
        .storage_layout
        .data_dir()
        .join("optional-engines")
        .join("nzbget")
        .join(&MANIFEST.version)
        .join(target)
}

pub(crate) async fn installed_engine(app: &tauri::AppHandle<Wry>) -> Result<PathBuf, String> {
    let (target, payload) = selected_payload()?;
    let dir = installation_dir(app, &target);
    let verified = dir.clone();
    tokio::task::spawn_blocking(move || verify_directory(&verified, payload))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| {
            format!("NZBGet is unavailable. Enable Usenet to install it. ({error})")
        })?;
    Ok(dir)
}

/// Called only after the user explicitly enables Usenet.
pub(crate) async fn install_engine(app: &tauri::AppHandle<Wry>) -> Result<(), String> {
    let _guard = INSTALL_GATE.lock().await;
    let (target, payload) = selected_payload()?;
    let dir = installation_dir(app, &target);
    let verified = dir.clone();
    if tokio::task::spawn_blocking(move || verify_directory(&verified, payload))
        .await
        .map_err(|error| error.to_string())?
        .is_ok()
    {
        return Ok(());
    }
    let parent = dir.parent().ok_or("Missing NZBGet installation parent")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    if crate::path_has_symlink_component(parent) {
        return Err("The NZBGet installation path contains a symbolic link.".into());
    }

    let work = tempfile::Builder::new()
        .prefix(".nzbget-install-")
        .tempdir_in(parent)
        .map_err(|error| error.to_string())?;
    let archive = work.path().join("engine.zip");
    let payload_dir = work.path().join("payload");
    let release = format!("nzbget-v{}", MANIFEST.version);
    let asset = format!("nzbget-{}-{target}.zip", MANIFEST.version);
    #[cfg(debug_assertions)]
    let test_package =
        std::env::var_os("FIRELINK_NZBGET_PACKAGE_DIR").map(|dir| PathBuf::from(dir).join(&asset));
    #[cfg(not(debug_assertions))]
    let test_package: Option<PathBuf> = None;
    if let Some(package) = test_package {
        tokio::fs::copy(package, &archive)
            .await
            .map_err(|error| error.to_string())?;
    } else {
        fetch_archive(&format!("{RELEASES}{release}/{asset}"), &archive).await?;
    }
    tokio::task::spawn_blocking(move || {
        let _work = work;
        fs::create_dir(&payload_dir)?;
        unpack_verified(&archive, &payload_dir, payload)?;
        verify_directory(&payload_dir, payload)?;
        promote_directory(&payload_dir, &dir)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| format!("Unable to install the NZBGet engine: {error}"))
}

async fn fetch_archive(url: &str, destination: &Path) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .timeout(std::time::Duration::from_secs(90))
        .build()
        .map_err(|_| "Unable to create the NZBGet download client.")?;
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
    let mut archive = zip::ZipArchive::new(File::open(archive)?)?;
    if archive.len() != payload.len() {
        return Err(invalid("unexpected NZBGet archive entries"));
    }
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index)?;
        let name = entry.name()?.into_owned();
        let expected = payload
            .get(&name)
            .ok_or_else(|| invalid("unexpected NZBGet archive path"))?;
        if !entry.is_file() || entry.is_symlink() || entry.size() != expected.bytes {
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
        io::copy(&mut entry.by_ref().take(expected.bytes + 1), &mut output)?;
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

fn promote_directory(staged: &Path, target: &Path) -> io::Result<()> {
    let backup = target.with_extension(format!("replaced-{}", uuid::Uuid::new_v4()));
    let had_previous = match fs::symlink_metadata(target) {
        Ok(metadata) => {
            if !metadata.is_dir() || crate::metadata_is_link_or_reparse(&metadata) {
                return Err(invalid("invalid previous NZBGet installation"));
            }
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
        let _ = fs::remove_dir_all(backup);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
