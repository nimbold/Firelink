// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

fn main() {
    #[cfg(target_os = "linux")]
    configure_linux_webkit_transport();
    firelink_lib::run()
}

#[cfg(target_os = "linux")]
fn configure_linux_webkit_transport() {
    let force_shm = std::env::var_os("WEBKIT_DMABUF_RENDERER_FORCE_SHM");
    let dmabuf = std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER");
    let compositing = std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE");
    if use_compatible_transport(
        force_shm.as_deref(),
        dmabuf.as_deref(),
        compositing.as_deref(),
    ) {
        // SAFETY: Called at the top of main() before Tauri, GTK, or any worker
        // threads start, so mutating the process environment cannot race with
        // concurrent readers.
        unsafe {
            std::env::set_var("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1");
        }
        firelink_lib::mark_synthesized_webkit_force_shm();
        return;
    }

    // Firelink v1.6.2 unconditionally set WEBKIT_DISABLE_DMABUF_RENDERER=1 and
    // did not strip it before spawning the updated AppImage or package installer.
    // On an immediate post-1.6.2 update restart, switch to the compatible SHM
    // transport so WebKitGTK 2.48-2.52 does not open a blank window.
    let data_dir = linux_standard_data_dir(
        std::env::var_os("XDG_DATA_HOME").as_deref(),
        std::env::var_os("HOME").as_deref(),
    );
    if should_override_v162_inherited_dmabuf_disable(
        force_shm.as_deref(),
        dmabuf.as_deref(),
        compositing.as_deref(),
        data_dir.as_deref(),
        std::time::SystemTime::now(),
    ) {
        // SAFETY: Called at the top of main() before Tauri, GTK, or any worker
        // threads start, so mutating the process environment cannot race with
        // concurrent readers.
        unsafe {
            std::env::remove_var("WEBKIT_DISABLE_DMABUF_RENDERER");
            std::env::set_var("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1");
        }
        firelink_lib::mark_synthesized_webkit_force_shm();
    }
}

// WebKitGTK chooses its buffer transport at process startup. Prefer the
// shared-memory transport over hardware DMA-BUF import to avoid blank windows
// on affected Linux drivers while keeping a valid accelerated backing store on
// WebKitGTK 2.44+ (unlike WEBKIT_DISABLE_DMABUF_RENDERER=1, which leaves the
// transport mode set empty and returns a null backing store on 2.48-2.52).
// Leave the display backend, sandbox and explicit WebKit choices alone.
#[cfg(any(target_os = "linux", test))]
fn use_compatible_transport(
    force_shm: Option<&std::ffi::OsStr>,
    dmabuf: Option<&std::ffi::OsStr>,
    compositing: Option<&std::ffi::OsStr>,
) -> bool {
    force_shm.is_none() && dmabuf.is_none() && compositing.is_none()
}

#[cfg(any(target_os = "linux", test))]
const V162_PRE_UPDATE_BACKUP_PREFIX: &str = "firelink.sqlite.backup-pre-update-v1.6.2-";
// Generous enough for slow disks, FUSE/NFS home directories, and
// APPIMAGE_EXTRACT_AND_RUN=1 extraction while still bounded to a recent v1.6.2 update.
#[cfg(any(target_os = "linux", test))]
const V162_PRE_UPDATE_BACKUP_WINDOW: std::time::Duration = std::time::Duration::from_secs(600);

#[cfg(any(target_os = "linux", all(unix, test)))]
fn linux_standard_data_dir(
    xdg_data_home: Option<&std::ffi::OsStr>,
    home: Option<&std::ffi::OsStr>,
) -> Option<std::path::PathBuf> {
    if let Some(xdg) = xdg_data_home.filter(|value| !value.is_empty()) {
        let base = std::path::PathBuf::from(xdg);
        if base.is_absolute() {
            return Some(base.join("com.nimbold.firelink"));
        }
    }
    let home = home.filter(|value| !value.is_empty())?;
    let base = std::path::PathBuf::from(home);
    base.is_absolute()
        .then(|| base.join(".local/share/com.nimbold.firelink"))
}

#[cfg(any(target_os = "linux", test))]
fn has_recent_v162_pre_update_backup(
    data_dir: &std::path::Path,
    now: std::time::SystemTime,
) -> bool {
    let Ok(entries) = std::fs::read_dir(data_dir) else {
        return false;
    };
    entries.filter_map(Result::ok).any(|entry| {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            return false;
        };
        if !name.starts_with(V162_PRE_UPDATE_BACKUP_PREFIX) {
            return false;
        }
        let Ok(file_type) = entry.file_type() else {
            return false;
        };
        if !file_type.is_file() {
            return false;
        }
        let Ok(meta) = entry.metadata() else {
            return false;
        };
        let Ok(modified) = meta.modified() else {
            return false;
        };
        match now.duration_since(modified) {
            Ok(age) => age <= V162_PRE_UPDATE_BACKUP_WINDOW,
            Err(clock_skew) => clock_skew.duration() <= std::time::Duration::from_secs(10),
        }
    })
}

#[cfg(any(target_os = "linux", test))]
fn should_override_v162_inherited_dmabuf_disable(
    force_shm: Option<&std::ffi::OsStr>,
    dmabuf: Option<&std::ffi::OsStr>,
    compositing: Option<&std::ffi::OsStr>,
    data_dir: Option<&std::path::Path>,
    now: std::time::SystemTime,
) -> bool {
    if force_shm.is_some()
        || compositing.is_some()
        || dmabuf != Some(std::ffi::OsStr::new("1"))
    {
        return false;
    }
    data_dir.is_some_and(|dir| has_recent_v162_pre_update_backup(dir, now))
}

#[test]
fn respects_explicit_webkit_configuration() {
    assert!(use_compatible_transport(None, None, None));
    for value in ["0", "1", ""] {
        assert!(!use_compatible_transport(Some(value.as_ref()), None, None));
        assert!(!use_compatible_transport(None, Some(value.as_ref()), None));
        assert!(!use_compatible_transport(None, None, Some(value.as_ref())));
    }
    assert!(!use_compatible_transport(
        Some("1".as_ref()),
        Some("0".as_ref()),
        None
    ));
    assert!(!use_compatible_transport(
        Some("0".as_ref()),
        Some("1".as_ref()),
        Some("1".as_ref())
    ));
}

#[test]
fn overrides_v162_inherited_dmabuf_disable_only_for_recent_appimage_update() {
    #[cfg(unix)]
    {
        assert_eq!(
            linux_standard_data_dir(
                Some(std::ffi::OsStr::new("/xdg/data")),
                Some(std::ffi::OsStr::new("/home/user")),
            ),
            Some(std::path::PathBuf::from("/xdg/data/com.nimbold.firelink"))
        );
        assert_eq!(
            linux_standard_data_dir(None, Some(std::ffi::OsStr::new("/home/user"))),
            Some(std::path::PathBuf::from(
                "/home/user/.local/share/com.nimbold.firelink"
            ))
        );
        assert_eq!(
            linux_standard_data_dir(Some(std::ffi::OsStr::new("relative")), None),
            None
        );
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let now = std::time::SystemTime::now();

    assert!(!should_override_v162_inherited_dmabuf_disable(
        None,
        Some(std::ffi::OsStr::new("1")),
        None,
        Some(dir.path()),
        now,
    ));

    let backup = dir
        .path()
        .join("firelink.sqlite.backup-pre-update-v1.6.2-1735000000000-abcdef");
    std::fs::write(&backup, b"backup").expect("write backup");
    let backup_mtime = std::fs::metadata(&backup)
        .expect("meta")
        .modified()
        .expect("mtime");

    // Covers both AppImage and .deb/.rpm restarts within the 10-minute window.
    assert!(should_override_v162_inherited_dmabuf_disable(
        None,
        Some(std::ffi::OsStr::new("1")),
        None,
        Some(dir.path()),
        backup_mtime + std::time::Duration::from_secs(300),
    ));
    // Explicit user overrides stay untouched.
    assert!(!should_override_v162_inherited_dmabuf_disable(
        Some(std::ffi::OsStr::new("0")),
        Some(std::ffi::OsStr::new("1")),
        None,
        Some(dir.path()),
        backup_mtime + std::time::Duration::from_secs(30),
    ));
    assert!(!should_override_v162_inherited_dmabuf_disable(
        None,
        Some(std::ffi::OsStr::new("1")),
        Some(std::ffi::OsStr::new("1")),
        Some(dir.path()),
        backup_mtime + std::time::Duration::from_secs(30),
    ));
    // Stale v1.6.2 backups past the 10-minute window must not override manual user env vars.
    assert!(!should_override_v162_inherited_dmabuf_disable(
        None,
        Some(std::ffi::OsStr::new("1")),
        None,
        Some(dir.path()),
        backup_mtime + std::time::Duration::from_secs(700),
    ));
}
