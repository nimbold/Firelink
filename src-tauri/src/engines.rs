use std::path::{Path, PathBuf};
use tauri::Manager;

pub fn resolve_bundled_binary_path(
    app_handle: &tauri::AppHandle,
    engine: &str,
) -> Result<PathBuf, String> {
    let binary_name = crate::platform::engine_binary_name(engine);
    let target = crate::platform::target_triple();

    #[cfg(debug_assertions)]
    if let Some(runtime_root) = std::env::var_os("FIRELINK_ENGINE_RUNTIME_ROOT") {
        for candidate in runtime_candidates(Path::new(&runtime_root), &target, &binary_name) {
            if candidate.is_file() {
                let absolute = candidate.canonicalize().map_err(|error| {
                    format!("Failed to canonicalize '{}': {error}", candidate.display())
                })?;
                log::info!(
                    "Resolved development engine '{}' for target '{}'",
                    engine,
                    target
                );
                return Ok(absolute);
            }
        }
    }

    if let Ok(resource_dir) = app_handle.path().resource_dir() {
        for candidate in packaged_candidates(&resource_dir, &target, &binary_name) {
            if candidate.is_file() {
                log::info!("Resolved bundled '{}' for target '{}'", engine, target);
                return Ok(candidate);
            }
        }
    }

    if let Ok(exe_path) = std::env::current_exe() {
        for candidate in executable_relative_candidates(&exe_path, &target, &binary_name) {
            if candidate.is_file() {
                log::info!("Resolved bundled '{}' for target '{}'", engine, target);
                return Ok(candidate);
            }
        }
    }

    // Development payloads are intentionally discoverable from the checkout,
    // but a packaged/release app must never execute an engine selected by its
    // working directory. If the packaged resource or executable-relative
    // payload is missing, fail closed instead of allowing a same-named binary
    // from an untrusted CWD to take over the media/download process.
    if let Ok(cwd) = std::env::current_dir() {
        for candidate in development_candidates_for_runtime(&cwd, &target, &binary_name) {
            if candidate.is_file() {
                let absolute = candidate.canonicalize().map_err(|error| {
                    format!("Failed to canonicalize '{}': {error}", candidate.display())
                })?;
                log::info!("Resolved bundled '{}' for target '{}'", engine, target);
                return Ok(absolute);
            }
        }
    }

    Err(format!(
        "Could not find bundled binary '{}' for target '{}' (expected name: {})",
        engine, target, binary_name
    ))
}

fn development_candidates_for_runtime(
    cwd: &Path,
    target: &str,
    binary_name: &str,
) -> Vec<PathBuf> {
    #[cfg(debug_assertions)]
    {
        development_candidates(cwd, target, binary_name)
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = (cwd, target, binary_name);
        Vec::new()
    }
}

fn packaged_candidates(resource_dir: &Path, target: &str, binary_name: &str) -> Vec<PathBuf> {
    let mut candidates = vec![
        resource_dir
            .join("engine-dist")
            .join(target)
            .join(binary_name),
        resource_dir.join("engines").join(target).join(binary_name),
    ];
    if cfg!(target_os = "macos") {
        candidates.push(resource_dir.join("binaries").join(binary_name));
        candidates.push(resource_dir.join(binary_name));
    }
    candidates
}

fn executable_relative_candidates(
    executable: &Path,
    target: &str,
    binary_name: &str,
) -> Vec<PathBuf> {
    let Some(executable_dir) = executable.parent() else {
        return Vec::new();
    };
    let mut candidates = vec![
        executable_dir
            .join("engine-dist")
            .join(target)
            .join(binary_name),
        executable_dir
            .join("engines")
            .join(target)
            .join(binary_name),
    ];

    if cfg!(target_os = "macos") {
        if let Some(contents_dir) = executable_dir.parent() {
            candidates.push(
                contents_dir
                    .join("Resources")
                    .join("engine-dist")
                    .join(target)
                    .join(binary_name),
            );
            candidates.push(
                contents_dir
                    .join("Resources")
                    .join("binaries")
                    .join(binary_name),
            );
        }
    }
    candidates
}

#[cfg(any(debug_assertions, test))]
fn runtime_candidates(root: &Path, target: &str, binary_name: &str) -> Vec<PathBuf> {
    vec![root.join(target).join(binary_name)]
}

#[cfg(any(debug_assertions, test))]
fn development_candidates(cwd: &Path, target: &str, binary_name: &str) -> Vec<PathBuf> {
    let roots = [cwd.to_path_buf(), cwd.join("src-tauri")];
    let mut candidates = Vec::new();
    for root in roots {
        candidates.push(root.join("engine-dist").join(target).join(binary_name));
        candidates.push(root.join("binaries").join(target).join(binary_name));
        if cfg!(target_os = "macos") {
            candidates.push(root.join("binaries").join(binary_name));
        }
    }
    candidates
}

pub fn ytdlp_internal_dir(binary_path: &Path) -> Option<PathBuf> {
    binary_path.parent().map(|parent| parent.join("_internal"))
}

pub fn apply_aria2_environment(command: &mut std::process::Command, binary_path: &Path) {
    if let Some(modules_dir) = aria2_openssl_modules_dir(binary_path) {
        command.env("OPENSSL_MODULES", &modules_dir);
        #[cfg(target_os = "windows")]
        {
            let mut path = modules_dir.as_os_str().to_os_string();
            path.push(";");
            if let Some(existing) = std::env::var_os("PATH") {
                path.push(existing);
            }
            command.env("PATH", path);
        }
    }
    apply_tls_ca_environment(command);
}

pub fn apply_aria2_shell_environment(
    mut command: tauri_plugin_shell::process::Command,
    binary_path: &Path,
) -> tauri_plugin_shell::process::Command {
    if let Some(modules_dir) = aria2_openssl_modules_dir(binary_path) {
        command = command.env("OPENSSL_MODULES", modules_dir.to_string_lossy().into_owned());
        #[cfg(target_os = "windows")]
        {
            let mut path = modules_dir.to_string_lossy().into_owned();
            path.push(';');
            if let Ok(existing) = std::env::var("PATH") {
                path.push_str(&existing);
            }
            command = command.env("PATH", path);
        }
    }
    apply_tls_ca_shell_environment(command)
}

/// Populate `SSL_CERT_FILE` / `SSL_CERT_DIR` on Linux when unset so bundled
/// OpenSSL-linked sidecars (`aria2c` and `ffmpeg`) locate the host distro's CA
/// trust store across Debian/Ubuntu (`/etc/ssl/certs/...`), Fedora/RHEL
/// (`/etc/pki/tls/...`), openSUSE (`/etc/ssl/ca-bundle.pem`), and Arch/Alpine.
pub fn apply_tls_ca_environment(command: &mut std::process::Command) {
    #[cfg(target_os = "linux")]
    for (key, path) in resolve_linux_tls_ca_env() {
        command.env(key, path);
    }
    #[cfg(not(target_os = "linux"))]
    let _ = command;
}

pub fn apply_tls_ca_shell_environment(
    #[cfg_attr(not(target_os = "linux"), allow(unused_mut))]
    mut command: tauri_plugin_shell::process::Command,
) -> tauri_plugin_shell::process::Command {
    #[cfg(target_os = "linux")]
    for (key, path) in resolve_linux_tls_ca_env() {
        command = command.env(key, path.to_string_lossy().into_owned());
    }
    command
}

#[cfg(any(target_os = "linux", test))]
const LINUX_CA_CERT_FILE_CANDIDATES: &[&str] = &[
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/pki/tls/cert.pem",
    "/etc/ssl/ca-bundle.pem",
    "/etc/ssl/cert.pem",
    "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
];

#[cfg(any(target_os = "linux", test))]
const LINUX_CA_CERT_DIR_CANDIDATES: &[&str] = &[
    "/etc/ssl/certs",
    "/etc/pki/tls/certs",
];

#[cfg(any(target_os = "linux", test))]
fn resolve_linux_tls_ca_env() -> Vec<(&'static str, PathBuf)> {
    let existing_file = std::env::var_os("SSL_CERT_FILE");
    let existing_dir = std::env::var_os("SSL_CERT_DIR");
    let file_candidates: Vec<&Path> = LINUX_CA_CERT_FILE_CANDIDATES
        .iter()
        .copied()
        .map(Path::new)
        .collect();
    let dir_candidates: Vec<&Path> = LINUX_CA_CERT_DIR_CANDIDATES
        .iter()
        .copied()
        .map(Path::new)
        .collect();
    resolve_linux_tls_ca_env_from(
        existing_file.as_deref(),
        existing_dir.as_deref(),
        &file_candidates,
        &dir_candidates,
    )
}

#[cfg(any(target_os = "linux", test))]
fn resolve_linux_tls_ca_env_from(
    existing_file: Option<&std::ffi::OsStr>,
    existing_dir: Option<&std::ffi::OsStr>,
    file_candidates: &[&Path],
    dir_candidates: &[&Path],
) -> Vec<(&'static str, PathBuf)> {
    // If the user or host environment already configured an explicit CA bundle
    // or CA directory, do not inject additional default system trust paths.
    if existing_file.is_some_and(|value| !value.is_empty())
        || existing_dir.is_some_and(|value| !value.is_empty())
    {
        return Vec::new();
    }

    let mut env = Vec::new();
    if let Some(found_file) = file_candidates.iter().find(|candidate| {
        std::fs::File::open(candidate)
            .and_then(|file| file.metadata())
            .is_ok_and(|metadata| metadata.is_file() && metadata.len() > 0)
    }) {
        env.push(("SSL_CERT_FILE", found_file.to_path_buf()));
    }
    if let Some(found_dir) = dir_candidates.iter().find(|candidate| {
        std::fs::read_dir(candidate).is_ok_and(|mut entries| entries.next().is_some())
    }) {
        env.push(("SSL_CERT_DIR", found_dir.to_path_buf()));
    }
    env
}

fn aria2_openssl_modules_dir(binary_path: &Path) -> Option<PathBuf> {
    if !cfg!(any(target_os = "macos", target_os = "windows")) {
        return None;
    }

    let modules_dir = binary_path
        .parent()?
        .join("aria2-libs");

    modules_dir.is_dir().then_some(modules_dir)
}

#[cfg(test)]
mod tests {
    use super::{
        development_candidates, development_candidates_for_runtime, packaged_candidates,
        resolve_linux_tls_ca_env, resolve_linux_tls_ca_env_from, runtime_candidates,
        LINUX_CA_CERT_DIR_CANDIDATES, LINUX_CA_CERT_FILE_CANDIDATES,
    };
    use std::ffi::OsStr;
    use std::path::Path;

    #[test]
    fn canonical_packaged_layout_is_target_scoped() {
        let candidates = packaged_candidates(
            Path::new("/resources"),
            "x86_64-unknown-linux-gnu",
            "yt-dlp-x86_64-unknown-linux-gnu",
        );
        assert_eq!(
            candidates[0],
            Path::new(
                "/resources/engine-dist/x86_64-unknown-linux-gnu/yt-dlp-x86_64-unknown-linux-gnu"
            )
        );
    }

    #[test]
    fn canonical_development_layout_is_target_scoped() {
        let candidates = development_candidates(
            Path::new("/repo"),
            "x86_64-pc-windows-msvc",
            "aria2c-x86_64-pc-windows-msvc.exe",
        );
        assert_eq!(
            candidates[0],
            Path::new("/repo/engine-dist/x86_64-pc-windows-msvc/aria2c-x86_64-pc-windows-msvc.exe")
        );
    }

    #[test]
    fn configured_development_layout_is_target_scoped() {
        let candidates = runtime_candidates(
            Path::new("/tmp/firelink-engine-run/engine-dist"),
            "x86_64-unknown-linux-gnu",
            "yt-dlp-x86_64-unknown-linux-gnu",
        );
        assert_eq!(
            candidates[0],
            Path::new(
                "/tmp/firelink-engine-run/engine-dist/x86_64-unknown-linux-gnu/yt-dlp-x86_64-unknown-linux-gnu"
            )
        );
    }

    #[test]
    fn development_resolution_is_disabled_in_release_builds() {
        let candidates = development_candidates_for_runtime(
            Path::new("/repo"),
            "x86_64-unknown-linux-gnu",
            "yt-dlp-x86_64-unknown-linux-gnu",
        );

        if cfg!(debug_assertions) {
            assert!(!candidates.is_empty());
        } else {
            assert!(candidates.is_empty());
        }
    }

    #[test]
    fn linux_ca_candidate_lists_cover_major_distributions() {
        let _ = resolve_linux_tls_ca_env();
        assert!(LINUX_CA_CERT_FILE_CANDIDATES.contains(&"/etc/ssl/certs/ca-certificates.crt"));
        assert!(LINUX_CA_CERT_FILE_CANDIDATES.contains(&"/etc/pki/tls/certs/ca-bundle.crt"));
        assert!(LINUX_CA_CERT_FILE_CANDIDATES.contains(&"/etc/pki/tls/cert.pem"));
        assert!(LINUX_CA_CERT_FILE_CANDIDATES.contains(&"/etc/ssl/ca-bundle.pem"));
        assert!(LINUX_CA_CERT_DIR_CANDIDATES.contains(&"/etc/ssl/certs"));
        assert!(LINUX_CA_CERT_DIR_CANDIDATES.contains(&"/etc/pki/tls/certs"));
    }

    #[test]
    fn linux_tls_ca_discovery_selects_first_non_empty_bundle_and_dir() {
        let dir = tempfile::tempdir().expect("tempdir");
        let missing = dir.path().join("missing.pem");
        let empty = dir.path().join("empty.pem");
        std::fs::write(&empty, b"").expect("write empty file");
        let empty_cert_dir = dir.path().join("empty-certs");
        std::fs::create_dir_all(&empty_cert_dir).expect("create empty cert dir");
        let fedora_dir = dir.path().join("pki").join("tls").join("certs");
        std::fs::create_dir_all(&fedora_dir).expect("create fedora cert dir");
        let fedora_bundle = fedora_dir.join("ca-bundle.crt");
        std::fs::write(&fedora_bundle, b"-----BEGIN CERTIFICATE-----\n").expect("write bundle");

        let resolved = resolve_linux_tls_ca_env_from(
            None,
            None,
            &[missing.as_path(), empty.as_path(), fedora_bundle.as_path()],
            &[
                dir.path().join("missing-dir").as_path(),
                empty_cert_dir.as_path(),
                fedora_dir.as_path(),
            ],
        );
        assert_eq!(
            resolved,
            vec![
                ("SSL_CERT_FILE", fedora_bundle.clone()),
                ("SSL_CERT_DIR", fedora_dir.clone()),
            ]
        );

        // Existing non-empty user configuration (either file or dir) must never be
        // overwritten or widened with default system trust paths.
        assert!(resolve_linux_tls_ca_env_from(
            Some(OsStr::new("/custom/corp-ca.pem")),
            None,
            &[fedora_bundle.as_path()],
            &[fedora_dir.as_path()],
        )
        .is_empty());
        assert!(resolve_linux_tls_ca_env_from(
            None,
            Some(OsStr::new("/custom/certs")),
            &[fedora_bundle.as_path()],
            &[fedora_dir.as_path()],
        )
        .is_empty());

        // Empty env vars are treated as unset and filled from host defaults.
        let empty_env = resolve_linux_tls_ca_env_from(
            Some(OsStr::new("")),
            Some(OsStr::new("")),
            &[fedora_bundle.as_path()],
            &[fedora_dir.as_path()],
        );
        assert_eq!(
            empty_env,
            vec![
                ("SSL_CERT_FILE", fedora_bundle),
                ("SSL_CERT_DIR", fedora_dir),
            ]
        );
    }
}
