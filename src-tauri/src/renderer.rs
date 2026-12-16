// Native recovery must work even if index.html never executes. Probe the
// mounted document independently of hydration, network access and frame timers.
use crate::Aria2DaemonGuard;
use std::sync::atomic::Ordering;
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tokio::sync::{oneshot, Semaphore};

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
    Saturated,
}

// A timeout drops our receiver but WebKit can retain its callback indefinitely.
// Bound retained callbacks while leaving headroom across hide/restore cycles
// and post-confirmation rechecks.
fn probe_slots() -> Arc<Semaphore> {
    Arc::new(Semaphore::new(MAX_PENDING_PROBES))
}

fn should_abort_confirmed_recovery(probe: Probe) -> bool {
    probe == Probe::Healthy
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
                    let _ = tx.send(result == "true");
                }
            },
        )
        .is_err()
    {
        return Probe::Unhealthy;
    }
    if matches!(
        tokio::time::timeout(Duration::from_secs(5), rx).await,
        Ok(Ok(true))
    ) {
        Probe::Healthy
    } else {
        Probe::Unhealthy
    }
}

#[derive(Default)]
struct Health {
    missed: bool,
    notified: bool,
}

impl Health {
    fn should_prompt(&mut self, healthy: bool) -> bool {
        if healthy {
            *self = Self::default();
            return false;
        }
        let prompt = self.missed && !self.notified;
        self.missed = true;
        self.notified |= prompt;
        prompt
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Owner {
    generation: u64,
    session: Option<String>,
}

fn owner(window: &WebviewWindow) -> Option<Owner> {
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
    Some(Owner {
        generation,
        session,
    })
}

pub fn monitor(window: &WebviewWindow) {
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let child = label != "main";
    tauri::async_runtime::spawn(async move {
        let slots = probe_slots();
        let mut previous = None;
        let mut health = Health::default();
        loop {
            tokio::time::sleep(Duration::from_secs(if health.missed && !health.notified {
                5
            } else if child {
                10
            } else {
                20
            }))
            .await;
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
                let _ = window.show();
            }
            let current = owner(&window);
            if current != previous {
                health = Health::default();
                previous = current;
            }
            let Some(expected) = previous.as_ref() else {
                continue;
            };
            let healthy = match mounted(&window, &slots).await {
                Probe::Healthy => true,
                Probe::Unhealthy => false,
                Probe::Saturated => continue,
            };
            if owner(&window).as_ref() != Some(expected) || !health.should_prompt(healthy) {
                continue;
            }
            let kind = if child { "child" } else { "main" };
            let state = app.state::<crate::MainWindowRestoreState>();
            let _dialog = if child {
                None
            } else {
                let lease = state.recovery_dialog.lock().await;
                if owner(&window).as_ref() != Some(expected) {
                    continue;
                }
                Some(lease)
            };
            log::warn!("renderer_unresponsive window={kind}");
            if !confirm(&app, kind).await || owner(&window).as_ref() != Some(expected) {
                continue;
            }
            if should_abort_confirmed_recovery(mounted(&window, &slots).await) {
                health = Health::default();
                continue;
            }
            if owner(&window).as_ref() != Some(expected) {
                continue;
            }
            if child {
                // Revalidate on the UI thread immediately before destroying
                // the child. A reload can start while the dialog is visible.
                let expected = expected.clone();
                let _ = app.run_on_main_thread(move || {
                    if owner(&window) == Some(expected) {
                        let _ = window.destroy();
                    }
                });
            } else {
                crate::request_app_shutdown_with_recovery(
                    &app,
                    None,
                    None,
                    Some(expected.generation),
                );
            }
        }
    });
}

// Release the previous shutdown fence before waiting for the user. A later
// attempt invalidates this dialog even if that attempt is itself cancelled.
pub fn offer_exit_retry(app: AppHandle, generation: u64) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<crate::MainWindowRestoreState>();
        let _dialog = state.recovery_dialog.lock().await;
        if app
            .state::<Aria2DaemonGuard>()
            .is_shutdown_recovery_current(generation)
            && confirm(&app, "exit").await
        {
            crate::request_app_shutdown_with_recovery(&app, None, None, Some(generation));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn confirmed_recovery_only_aborts_when_recheck_proves_healthy() {
        assert!(should_abort_confirmed_recovery(Probe::Healthy));
        assert!(!should_abort_confirmed_recovery(Probe::Unhealthy));
        assert!(!should_abort_confirmed_recovery(Probe::Saturated));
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
            assert_eq!(health.should_prompt(ok), prompt);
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
}
