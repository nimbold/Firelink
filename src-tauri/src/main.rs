// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

fn main() {
    #[cfg(target_os = "linux")]
    if use_compatible_transport(
        std::env::var_os("WEBKIT_DMABUF_RENDERER_FORCE_SHM").as_deref(),
        std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").as_deref(),
        std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").as_deref(),
    ) {
        // Before Tauri, GTK or any worker threads start.
        std::env::set_var("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1");
    }
    firelink_lib::run()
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
