// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

fn main() {
    #[cfg(target_os = "linux")]
    if use_compatible_transport(
        std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").as_deref(),
        std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").as_deref(),
    ) {
        // Before Tauri, GTK or any worker threads start.
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    firelink_lib::run()
}

// WebKitGTK chooses its buffer transport at process startup. Avoid the DMA-BUF
// import path that can leave an otherwise responsive webview blank (#49).
// Leave the display backend, sandbox and explicit WebKit choices alone.
#[cfg(any(target_os = "linux", test))]
fn use_compatible_transport(
    dmabuf: Option<&std::ffi::OsStr>,
    compositing: Option<&std::ffi::OsStr>,
) -> bool {
    dmabuf.is_none() && compositing.is_none()
}

#[test]
fn respects_explicit_webkit_configuration() {
    assert!(use_compatible_transport(None, None));
    for value in ["0", "1", ""] {
        assert!(!use_compatible_transport(Some(value.as_ref()), None));
        assert!(!use_compatible_transport(None, Some(value.as_ref())));
    }
}
