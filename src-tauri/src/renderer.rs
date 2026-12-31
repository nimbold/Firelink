// Native recovery must work even if index.html never executes. Probe the
// mounted document independently of hydration, network access and frame timers.
use crate::Aria2DaemonGuard;
use std::sync::atomic::Ordering;
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tokio::sync::{oneshot, Semaphore};

#[cfg(target_os = "linux")]
mod gtk_frame;

const MAX_PENDING_PROBES: usize = 8;

pub struct Language(RwLock<String>);

impl Language {
    pub fn new(language: String) -> Self {
        Self(RwLock::new(language))
    }

    pub fn get(&self) -> String {
        self.0
            .read()
            .map(|value| value.clone())
            .unwrap_or_else(|_| "system".into())
    }

    pub fn set(&self, language: String) {
        if let Ok(mut guard) = self.0.write() {
            *guard = language;
        }
    }
}

fn catalog() -> &'static serde_json::Value {
    static CATALOG: OnceLock<serde_json::Value> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str(include_str!("../../src/i18n/nativeRecovery.json")).unwrap()
    })
}

fn message(language: &str, key: &str) -> String {
    let catalog = catalog();
    let primary = language
        .trim()
        .split(['-', '_', '.'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let language = match primary.as_str() {
        "zh" => "zh-CN",
        "iw" => "he",
        "" => "en",
        lang => lang,
    };
    catalog[language][key]
        .as_str()
        .unwrap_or_else(|| catalog["en"][key].as_str().unwrap())
        .into()
}

async fn confirm(app: &AppHandle, key: &str) -> bool {
    let saved = app
        .try_state::<Language>()
        .map(|language| language.get())
        .unwrap_or_else(|| "system".into());
    let language = if saved.trim().eq_ignore_ascii_case("system") {
        ["LC_ALL", "LC_MESSAGES", "LANG"]
            .iter()
            .filter_map(|key| std::env::var(key).ok())
            .find(|value| !value.is_empty())
            .unwrap_or_default()
    } else {
        saved
    };
    let (tx, rx) = oneshot::channel();
    app.dialog()
        .message(message(&language, key))
        .title("Firelink")
        .buttons(MessageDialogButtons::YesNo)
        .show(move |ok| {
            let _ = tx.send(ok);
        });
    rx.await.unwrap_or(false)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Probe {
    Healthy,
    Unhealthy,
    Blank,
    #[cfg(any(target_os = "linux", test))]
    Inconclusive,
    Saturated,
}

// A timeout drops our receiver but WebKit can retain its callback indefinitely.
// Bound retained callbacks while leaving headroom across hide/restore cycles
// and post-confirmation rechecks.
fn probe_slots() -> Arc<Semaphore> {
    Arc::new(Semaphore::new(MAX_PENDING_PROBES))
}

#[cfg(any(target_os = "linux", test))]
fn sanitize_diag_token(value: Option<&str>) -> String {
    let Some(raw) = value else {
        return "unset".into();
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "empty".into();
    }
    if trimmed.len() <= 32
        && trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | ','))
    {
        trimmed.into()
    } else {
        "set".into()
    }
}

#[cfg(any(target_os = "linux", test))]
fn presence_flag(value: Option<&str>) -> &'static str {
    if value.is_some_and(|raw| !raw.trim().is_empty()) {
        "set"
    } else {
        "unset"
    }
}

#[cfg(any(target_os = "linux", test))]
fn web_process_termination_reason(code: Option<i32>) -> String {
    match code {
        Some(0) => "crashed".into(),
        Some(1) => "exceeded_memory_limit".into(),
        Some(2) => "terminated_by_api".into(),
        Some(other) => format!("unknown({other})"),
        None => "unknown".into(),
    }
}

#[cfg(any(target_os = "linux", test))]
fn is_unexpected_web_process_termination(code: Option<i32>) -> bool {
    code != Some(2)
}

#[cfg(any(target_os = "linux", test))]
fn format_linux_diagnostics(
    gdk_backend: &str,
    env_var: impl Fn(&str) -> Option<String>,
) -> String {
    let token = |key: &str| sanitize_diag_token(env_var(key).as_deref());
    let present = |key: &str| presence_flag(env_var(key).as_deref());
    format!(
        "gdk_backend={} session_type={} wayland_display={} display={} gdk_backend_env={} dmabuf_disabled={} dmabuf_force_shm={} compositing_disabled={} sandbox_disabled={} force_sandbox={}",
        sanitize_diag_token(Some(gdk_backend)),
        token("XDG_SESSION_TYPE"),
        present("WAYLAND_DISPLAY"),
        present("DISPLAY"),
        token("GDK_BACKEND"),
        token("WEBKIT_DISABLE_DMABUF_RENDERER"),
        token("WEBKIT_DMABUF_RENDERER_FORCE_SHM"),
        token("WEBKIT_DISABLE_COMPOSITING_MODE"),
        token("WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS"),
        token("WEBKIT_FORCE_SANDBOX"),
    )
}

fn next_main_renderer_unhealthy(
    current: bool,
    sample: Probe,
    confirmed_unhealthy: bool,
) -> bool {
    match sample {
        Probe::Healthy => false,
        Probe::Blank | Probe::Unhealthy if confirmed_unhealthy => true,
        _ => current,
    }
}

#[cfg(any(target_os = "linux", test))]
const SAMPLE_WIDTH: i32 = 192;
#[cfg(any(target_os = "linux", test))]
const SAMPLE_HEIGHT: i32 = 128;

// Firelink's Linux windows are opaque. Only a complete, essentially uniform
// frame is positive evidence. Never infer failure from a particular theme,
// amount of text, download count, or an unreadable/transparent GL surface.
#[cfg(any(target_os = "linux", test))]
fn classify_pixels(pixels: &[u8]) -> Probe {
    if pixels.len() != (SAMPLE_WIDTH * SAMPLE_HEIGHT * 4) as usize {
        return Probe::Inconclusive;
    }
    let mut min = [255u8; 3];
    let mut max = [0u8; 3];
    for pixel in pixels.chunks_exact(4) {
        let [alpha, r, g, b] =
            u32::from_ne_bytes([pixel[0], pixel[1], pixel[2], pixel[3]]).to_be_bytes();
        if alpha != 255 {
            return Probe::Inconclusive;
        }
        for (i, channel) in [r, g, b].into_iter().enumerate() {
            min[i] = min[i].min(channel);
            max[i] = max[i].max(channel);
        }
    }
    if (0..3).any(|i| max[i] - min[i] > 3) {
        Probe::Healthy
    } else {
        Probe::Blank
    }
}

fn should_abort_confirmed_recovery(original: Probe, recheck: Probe) -> bool {
    // A responsive document needs fresh positive evidence of a blank frame.
    // Keep the existing saturation policy for a genuinely hung renderer.
    !matches!(
        (original, recheck),
        (Probe::Blank, Probe::Blank) | (Probe::Unhealthy, Probe::Unhealthy | Probe::Saturated)
    )
}

async fn probe(window: &WebviewWindow, slots: &Arc<Semaphore>) -> Probe {
    let dom = mounted(window, slots).await;
    #[cfg(target_os = "linux")]
    if dom == Probe::Healthy {
        return gtk_frame::observe(window).await;
    }
    dom
}

// An empty root is still a reply from a responsive renderer. It cannot
// authorize the missing-flush fallback reserved for a stalled WebView.
fn dom_reply(result: &str) -> Probe {
    match result {
        "true" => Probe::Healthy,
        "false" => Probe::Blank,
        _ => Probe::Unhealthy,
    }
}

async fn mounted(window: &WebviewWindow, slots: &Arc<Semaphore>) -> Probe {
    // Saturation is not evidence that a replacement document is broken.
    let Ok(permit) = slots.clone().try_acquire_owned() else {
        return Probe::Saturated;
    };
    let (tx, rx) = oneshot::channel();
    // Each reply belongs to one probe. A late callback cannot satisfy the next.
    let tx = std::sync::Mutex::new(Some((tx, permit)));
    if window
        .eval_with_callback(
            "Boolean(document.querySelector('#root > *'))",
            move |result| {
                if let Some((tx, _permit)) = tx.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    let _ = tx.send(dom_reply(&result));
                }
            },
        )
        .is_err()
    {
        return Probe::Unhealthy;
    }
    match tokio::time::timeout(Duration::from_secs(5), rx).await {
        Ok(Ok(reply)) => reply,
        _ => Probe::Unhealthy,
    }
}

#[derive(Default)]
struct Health {
    missed: Option<Probe>,
    notified_blank: bool,
    notified_hung: bool,
}

impl Health {
    fn update_owner(&mut self, previous: &mut Option<Owner>, current: Option<Owner>) {
        if *previous != current {
            *self = Self::default();
            *previous = current;
        }
    }

    fn should_prompt(&mut self, sample: Probe) -> bool {
        let previous = self.missed.take();
        let notified = match sample {
            Probe::Healthy => {
                *self = Self::default();
                return false;
            }
            Probe::Saturated => return false,
            #[cfg(any(target_os = "linux", test))]
            Probe::Inconclusive => return false,
            Probe::Blank => &mut self.notified_blank,
            Probe::Unhealthy => &mut self.notified_hung,
        };
        self.missed = Some(sample);
        let prompt = previous == Some(sample) && !*notified;
        *notified |= prompt;
        prompt
    }

    fn needs_retry(&self) -> bool {
        match self.missed {
            Some(Probe::Blank) => !self.notified_blank,
            Some(Probe::Unhealthy) => !self.notified_hung,
            _ => false,
        }
    }

    fn is_confirmed_unhealthy(&self) -> bool {
        self.notified_blank || self.notified_hung
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Recovery {
    pub generation: u64,
    pub allow_missing_flush: bool,
}

impl Recovery {
    fn confirmed(generation: u64, reason: Probe) -> Self {
        Self {
            generation,
            allow_missing_flush: reason == Probe::Unhealthy,
        }
    }
}

// Visibility and dimensions can return to their original values while a
// probe or native dialog is pending. Keep a revision across those transitions.
#[derive(Clone, Default)]
pub(super) struct SurfaceRevision(Arc<std::sync::atomic::AtomicU64>);

impl SurfaceRevision {
    pub(super) fn current(&self) -> u64 {
        self.0.load(Ordering::Acquire)
    }

    pub(super) fn invalidate(&self) {
        self.0.fetch_add(1, Ordering::Release);
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Owner {
    revision: u64,
    generation: u64,
    session: Option<String>,
}

fn owner(window: &WebviewWindow, surface: &SurfaceRevision) -> Option<Owner> {
    let revision = surface.current();
    let guard = window.state::<Aria2DaemonGuard>();
    let generation = guard.shutdown_generation.load(Ordering::SeqCst);
    if guard.is_shutting_down() || !window.is_visible().ok()? || window.is_minimized().ok()? {
        return None;
    }
    let session = if window.label() == "main" {
        None
    } else {
        window
            .state::<crate::properties_window::PropertiesWindowRegistry>()
            .recovery_session(window.label())?
    };
    (surface.current() == revision).then_some(Owner {
        revision,
        generation,
        session,
    })
}

pub(super) fn monitor(window: &WebviewWindow, surface: SurfaceRevision) {
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let child = label != "main";
    #[cfg(target_os = "linux")]
    gtk_frame::track(window, surface.clone());
    tauri::async_runtime::spawn(async move {
        let slots = probe_slots();
        let mut previous = None;
        let mut health = Health::default();
        #[cfg(target_os = "linux")]
        let mut first_paint = true;
        loop {
            let delay = if health.needs_retry() {
                5
            } else if child {
                10
            } else {
                20
            };
            {
                #[cfg(target_os = "linux")]
                let restore_state = app.state::<crate::MainWindowRestoreState>();
                // On Linux, wake promptly on initial mount and restore while
                // coalescing repeated requests and keeping the retry backoff.
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(delay)) => {},
                    #[cfg(target_os = "linux")]
                    _ = restore_state.frame_requested.notified(), if !child && !health.needs_retry() => {},
                }
            }
            let Some(window) = app.get_webview_window(&label) else {
                break;
            };
            if child
                && !app.state::<Aria2DaemonGuard>().is_shutting_down()
                && !window.is_visible().unwrap_or(true)
                && app
                    .state::<crate::properties_window::PropertiesWindowRegistry>()
                    .awaiting_reveal(&label)
            {
                // JS may have stalled before installing its own reveal timer.
                crate::sync_macos_activation_policy_for_visible_window(&app);
                let _ = window.show();
                crate::activate_macos_app_for_window(&app, Some(&label));
            }
            let current = owner(&window, &surface);
            health.update_owner(&mut previous, current);
            let Some(expected) = previous.as_ref() else {
                continue;
            };
            #[cfg(target_os = "linux")]
            let check_startup = first_paint
                && !child
                && app
                    .state::<crate::AppState>()
                    .frontend_core_ready_logged
                    .load(Ordering::Acquire);
            let result = probe(&window, &slots).await;
            if owner(&window, &surface).as_ref() != Some(expected) {
                health = Health::default();
                continue;
            }
            #[cfg(target_os = "linux")]
            if check_startup && result == Probe::Healthy {
                first_paint = false;
                log::info!("app_startup_milestone=gtk_frame_visible");
            }
            let prompt = health.should_prompt(result);
            if !child {
                let state = app.state::<crate::MainWindowRestoreState>();
                let current = state.main_renderer_unhealthy.load(Ordering::Acquire);
                let next =
                    next_main_renderer_unhealthy(current, result, health.is_confirmed_unhealthy());
                if next != current {
                    state.main_renderer_unhealthy.store(next, Ordering::Release);
                }
            }
            if !prompt {
                continue;
            }
            let kind = if child { "child" } else { "main" };
            let state = app.state::<crate::MainWindowRestoreState>();
            let _dialog = if child {
                None
            } else {
                // Never queue an old diagnosis behind an exit retry dialog.
                let Ok(lease) = state.recovery_dialog.try_lock() else {
                    health = Health::default();
                    continue;
                };
                Some(lease)
            };
            let event = if result == Probe::Blank {
                "renderer_blank_frame"
            } else {
                "renderer_unresponsive"
            };
            #[cfg(target_os = "linux")]
            {
                let diag = gtk_frame::diagnostics();
                log::warn!("{event} window={kind} {diag}");
                eprintln!("[firelink] {event} window={kind} {diag}");
            }
            #[cfg(not(target_os = "linux"))]
            log::warn!("{event} window={kind}");
            if !confirm(&app, kind).await || owner(&window, &surface).as_ref() != Some(expected) {
                continue;
            }
            let recheck = probe(&window, &slots).await;
            if owner(&window, &surface).as_ref() != Some(expected) {
                health = Health::default();
                continue;
            }
            if !child && recheck == Probe::Healthy {
                app.state::<crate::MainWindowRestoreState>()
                    .main_renderer_unhealthy
                    .store(false, Ordering::Release);
            }
            if should_abort_confirmed_recovery(result, recheck) {
                health = Health::default();
                continue;
            }
            // Serialize the final check and action with GTK reloads, unmaps
            // and resizes, including ones queued during the last probe.
            let expected = expected.clone();
            let surface = surface.clone();
            let _ = app.run_on_main_thread(move || {
                if owner(&window, &surface).as_ref() != Some(&expected) {
                    return;
                }
                if child {
                    let _ = window.destroy();
                } else {
                    crate::request_app_shutdown_with_recovery(
                        window.app_handle(),
                        None,
                        None,
                        Some(Recovery::confirmed(expected.generation, result)),
                    );
                }
            });
        }
    });
}

// Release the previous shutdown fence before waiting for the user. A later
// attempt invalidates this dialog even if that attempt is itself cancelled.
pub fn offer_exit_retry(app: AppHandle, generation: u64, revision: u64) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<crate::MainWindowRestoreState>();
        let _dialog = state.recovery_dialog.lock().await;
        if state.surface.current() == revision
            && app
                .state::<Aria2DaemonGuard>()
                .is_shutdown_recovery_current(generation)
            && confirm(&app, "exit").await
        {
            // A navigation can run between the native reply and this task.
            let target = app.clone();
            let _ = app.run_on_main_thread(move || {
                if target
                    .state::<crate::MainWindowRestoreState>()
                    .surface
                    .current()
                    == revision
                {
                    crate::request_app_shutdown_with_recovery(
                        &target,
                        None,
                        None,
                        Some(Recovery {
                            generation,
                            allow_missing_flush: true,
                        }),
                    );
                }
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn responsive_empty_documents_never_authorize_skipping_the_flush() {
        assert_eq!(dom_reply("true"), Probe::Healthy);
        assert_eq!(dom_reply("false"), Probe::Blank);
        assert!(!Recovery::confirmed(1, dom_reply("false")).allow_missing_flush);
        assert!(should_abort_confirmed_recovery(
            Probe::Unhealthy,
            dom_reply("false")
        ));
    }

    #[test]
    fn transient_surface_changes_invalidate_pending_evidence_and_consent() {
        let surface = SurfaceRevision::default();
        let snapshot = || Owner {
            generation: 5,
            session: None,
            revision: surface.current(),
        };
        let mut health = Health::default();
        let before = snapshot();
        let mut previous = Some(before.clone());
        assert!(!health.should_prompt(Probe::Blank));
        let observer = surface.clone();
        observer.invalidate();
        observer.invalidate();
        health.update_owner(&mut previous, Some(snapshot()));
        assert_ne!(previous, Some(before));
        assert!(!health.should_prompt(Probe::Blank));
        health.update_owner(&mut previous, Some(snapshot()));
        assert!(health.should_prompt(Probe::Blank));
    }

    #[test]
    fn a_declined_prompt_only_suppresses_that_failure_until_recovery() {
        use Probe::*;
        for (first, second) in [(Blank, Unhealthy), (Unhealthy, Blank)] {
            let mut health = Health::default();
            for reason in [first, second] {
                assert!(!health.should_prompt(reason));
                assert!(health.needs_retry());
                assert!(health.should_prompt(reason));
                assert!(!health.needs_retry());
                assert!(!health.should_prompt(Inconclusive));
            }
            for sample in [first, first, second, second, Healthy, first] {
                assert!(!health.should_prompt(sample));
            }
            assert!(health.should_prompt(first));
        }
    }

    #[test]
    fn a_responsive_dom_needs_a_real_frame_and_a_fresh_blank_after_consent() {
        use Probe::*;
        let mut health = Health::default();
        for sample in [
            Healthy,
            Blank,
            Inconclusive,
            Blank,
            Saturated,
            Blank,
            Unhealthy,
            Blank,
        ] {
            assert!(!health.should_prompt(sample));
        }
        assert!(health.should_prompt(Blank));
        assert!(!health.should_prompt(Blank));
        for sample in [Healthy, Inconclusive, Saturated, Unhealthy] {
            assert!(should_abort_confirmed_recovery(Blank, sample));
        }
        assert!(!should_abort_confirmed_recovery(Blank, Blank));
        assert!(!Recovery::confirmed(1, Blank).allow_missing_flush);
        assert!(Recovery::confirmed(1, Unhealthy).allow_missing_flush);
        assert!(!health.should_prompt(Healthy));
        assert!(!health.should_prompt(Blank));
        assert!(health.should_prompt(Blank));
    }

    #[test]
    fn opaque_blanks_do_not_depend_on_theme_and_sparse_content_is_enough() {
        let count = (SAMPLE_WIDTH * SAMPLE_HEIGHT) as usize;
        for color in [0xff000000_u32, 0xffffffff, 0xfff6f5f4, 0xff112244] {
            let mut pixels = color.to_ne_bytes().repeat(count);
            assert_eq!(classify_pixels(&pixels), Probe::Blank);
            pixels[..4].copy_from_slice(&(color ^ 0x00010101).to_ne_bytes());
            assert_eq!(classify_pixels(&pixels), Probe::Blank);
            pixels[4..8].copy_from_slice(&(color ^ 0x00800000).to_ne_bytes());
            assert_eq!(classify_pixels(&pixels), Probe::Healthy);
            pixels[8..12].fill(0);
            assert_eq!(classify_pixels(&pixels), Probe::Inconclusive);
            assert_eq!(classify_pixels(&pixels[4..]), Probe::Inconclusive);
        }
        assert_eq!(classify_pixels(&[]), Probe::Inconclusive);
    }

    #[test]
    fn timed_out_callbacks_cannot_accumulate_without_bound() {
        let slots = probe_slots();
        let pending: Vec<_> = (0..1000)
            .filter_map(|_| slots.clone().try_acquire_owned().ok())
            .collect();
        assert_eq!(pending.len(), MAX_PENDING_PROBES);
        drop(pending);
        assert_eq!(slots.available_permits(), MAX_PENDING_PROBES);
    }

    #[test]
    fn hung_recovery_accepts_another_stall_or_exhausted_callback_slots() {
        assert!(should_abort_confirmed_recovery(
            Probe::Unhealthy,
            Probe::Healthy
        ));
        assert!(!should_abort_confirmed_recovery(
            Probe::Unhealthy,
            Probe::Unhealthy
        ));
        assert!(!should_abort_confirmed_recovery(
            Probe::Unhealthy,
            Probe::Saturated
        ));
    }

    #[test]
    fn renderer_stalls_require_consecutive_misses_and_rearm_after_recovery() {
        let mut health = Health::default();
        for (ok, prompt) in [
            (false, false),
            (true, false),
            (false, false),
            (false, true),
            (false, false),
            (true, false),
            (false, false),
            (false, true),
        ] {
            assert_eq!(
                health.should_prompt(if ok { Probe::Healthy } else { Probe::Unhealthy }),
                prompt
            );
        }
    }

    #[test]
    fn recovery_messages_are_available_before_webview_initialization() {
        for key in ["main", "child", "exit"] {
            assert_eq!(message("unknown", key), message("en", key));
            for locale in [
                "zh_CN.UTF-8",
                "ZH_CN.UTF-8",
                "he",
                "IW_IL.UTF-8",
                "fa",
                " FA_IR ",
                "uk",
                "ru",
                "RU_RU.UTF-8",
            ] {
                assert_ne!(message(locale, key), message("en", key));
            }
        }
    }

    #[test]
    fn language_state_tracks_runtime_updates() {
        let language = Language::new("system".into());
        assert_eq!(language.get(), "system");
        language.set("fa".into());
        assert_eq!(language.get(), "fa");
    }

    #[test]
    fn main_renderer_unhealthy_requires_confirmed_failure_and_clears_only_on_healthy_probe() {
        use Probe::*;
        let mut health = Health::default();
        let mut unhealthy = false;

        // A single transient failure must not disable normal close-to-tray.
        assert!(!health.should_prompt(Unhealthy));
        unhealthy = next_main_renderer_unhealthy(unhealthy, Unhealthy, health.is_confirmed_unhealthy());
        assert!(!unhealthy);

        // Two consecutive identical failures confirm unhealthy state.
        assert!(health.should_prompt(Unhealthy));
        unhealthy = next_main_renderer_unhealthy(unhealthy, Unhealthy, health.is_confirmed_unhealthy());
        assert!(unhealthy);

        // Ambiguous probes never clear a confirmed failure.
        unhealthy = next_main_renderer_unhealthy(unhealthy, Inconclusive, health.is_confirmed_unhealthy());
        assert!(unhealthy);
        unhealthy = next_main_renderer_unhealthy(unhealthy, Saturated, health.is_confirmed_unhealthy());
        assert!(unhealthy);

        // A confirmed healthy probe clears both Health and unhealthy close state.
        assert!(!health.should_prompt(Healthy));
        unhealthy = next_main_renderer_unhealthy(unhealthy, Healthy, health.is_confirmed_unhealthy());
        assert!(!unhealthy);
        assert!(!health.is_confirmed_unhealthy());

        // Same 2-miss policy for Blank frames.
        assert!(!health.should_prompt(Blank));
        unhealthy = next_main_renderer_unhealthy(unhealthy, Blank, health.is_confirmed_unhealthy());
        assert!(!unhealthy);
        assert!(health.should_prompt(Blank));
        unhealthy = next_main_renderer_unhealthy(unhealthy, Blank, health.is_confirmed_unhealthy());
        assert!(unhealthy);
    }

    #[test]
    fn linux_renderer_diagnostics_sanitize_values_and_classify_web_process_exit() {
        assert_eq!(web_process_termination_reason(Some(0)), "crashed");
        assert_eq!(
            web_process_termination_reason(Some(1)),
            "exceeded_memory_limit"
        );
        assert_eq!(web_process_termination_reason(Some(2)), "terminated_by_api");
        assert_eq!(web_process_termination_reason(Some(9)), "unknown(9)");
        assert_eq!(web_process_termination_reason(None), "unknown");
        assert!(is_unexpected_web_process_termination(Some(0)));
        assert!(is_unexpected_web_process_termination(Some(1)));
        assert!(!is_unexpected_web_process_termination(Some(2)));
        assert!(is_unexpected_web_process_termination(None));

        let diag = format_linux_diagnostics("wayland", |key| match key {
            "XDG_SESSION_TYPE" => Some("wayland".into()),
            "WAYLAND_DISPLAY" => Some("/run/user/1000/wayland-0".into()),
            "DISPLAY" => Some(":0".into()),
            "GDK_BACKEND" => Some("wayland,x11".into()),
            "WEBKIT_DISABLE_DMABUF_RENDERER" => Some("1".into()),
            "WEBKIT_FORCE_SANDBOX" => Some("/secret/path?token=abc".into()),
            _ => None,
        });
        assert_eq!(
            diag,
            "gdk_backend=wayland session_type=wayland wayland_display=set display=set gdk_backend_env=wayland,x11 dmabuf_disabled=1 dmabuf_force_shm=unset compositing_disabled=unset sandbox_disabled=unset force_sandbox=set"
        );
        assert!(!diag.contains("wayland-0"));
        assert!(!diag.contains("secret"));
        assert!(!diag.contains("token"));
    }

    #[tokio::test]
    async fn monitor_wait_select_honors_cfg_branch_and_retry_guard() {
        let notify = tokio::sync::Notify::new();
        notify.notify_one();

        let mut woke_from_notify = false;
        let child = false;
        let needs_retry = false;
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(5)) => {},
            #[cfg(all())]
            _ = notify.notified(), if !child && !needs_retry => {
                woke_from_notify = true;
            },
        }
        assert!(woke_from_notify);

        notify.notify_one();
        let mut woke_from_timer = false;
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(1)) => {
                woke_from_timer = true;
            },
            #[cfg(all())]
            _ = notify.notified(), if !child && !true => {},
            #[cfg(any())]
            _ = nonexistent_branch_compiles_out() => {},
        }
        assert!(woke_from_timer);
    }
}
