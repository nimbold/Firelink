use serde::Serialize;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

pub(crate) struct FrontendExitFlush {
    pub(crate) next_request: AtomicU64,
    pub(crate) completed: tokio::sync::watch::Sender<FrontendExitStatus>,
    pub(crate) status: Mutex<FrontendExitStatus>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FrontendExitStatus {
    pub(crate) request: u64,
    pub(crate) succeeded: Option<bool>,
    pub(crate) final_flush: FinalFlush,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FinalFlush {
    NotRequested,
    Pending,
    Completed(bool),
}

impl FrontendExitFlush {
    pub(crate) fn new() -> Self {
        let (completed, _) = tokio::sync::watch::channel(FrontendExitStatus {
            request: 0,
            succeeded: None,
            final_flush: FinalFlush::NotRequested,
        });
        Self {
            next_request: AtomicU64::new(0),
            completed,
            status: Mutex::new(FrontendExitStatus {
                request: 0,
                succeeded: None,
                final_flush: FinalFlush::NotRequested,
            }),
        }
    }

    pub(crate) fn request(&self) -> u64 {
        let mut current = self
            .status
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let request = self.next_request.fetch_add(1, Ordering::AcqRel) + 1;
        let next = FrontendExitStatus {
            request,
            succeeded: None,
            final_flush: FinalFlush::NotRequested,
        };
        *current = next;
        self.completed.send_replace(next);
        request
    }

    pub(crate) fn finish(&self, request: u64, succeeded: bool) -> bool {
        let mut current = self
            .status
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if current.request != request || current.succeeded.is_some() {
            return false;
        }
        let next = FrontendExitStatus {
            request,
            succeeded: Some(succeeded),
            final_flush: FinalFlush::NotRequested,
        };
        *current = next;
        self.completed.send_replace(next);
        true
    }

    fn transition_final_flush(&self, request: u64, from: FinalFlush, to: FinalFlush) -> bool {
        let mut current = self
            .status
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if current.request != request
            || current.succeeded != Some(true)
            || current.final_flush != from
        {
            return false;
        }
        current.final_flush = to;
        self.completed.send_replace(*current);
        true
    }

    pub(crate) fn begin_final_flush(&self, request: u64) -> bool {
        self.transition_final_flush(request, FinalFlush::NotRequested, FinalFlush::Pending)
    }

    pub(crate) fn finalize(&self, request: u64, succeeded: bool) -> bool {
        self.transition_final_flush(
            request,
            FinalFlush::Pending,
            FinalFlush::Completed(succeeded),
        )
    }

    // Resolve both failed delivery and timeout under the same lock as the
    // acknowledgement. Only an already committed success can beat the timeout.
    pub(crate) fn close_final_flush(&self, request: u64) -> bool {
        self.finalize(request, false);
        let status = self.current();
        status.request == request && status.final_flush == FinalFlush::Completed(true)
    }

    pub(crate) fn current(&self) -> FrontendExitStatus {
        *self
            .status
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingTrayAction {
    pub(crate) id: String,
    pub(crate) action: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrayActionExecution {
    pub(crate) failed_count: u32,
    pub(crate) operation_failed: bool,
    pub(crate) persistence_failed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrayActionClaim {
    pub(crate) should_execute: bool,
    pub(crate) execution: Option<TrayActionExecution>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct PendingTrayActionEntry {
    pub(crate) delivery: PendingTrayAction,
    pub(crate) attempted: bool,
    pub(crate) execution: Option<TrayActionExecution>,
}

pub(crate) struct PendingTrayActionQueue {
    pending: Mutex<VecDeque<PendingTrayActionEntry>>,
    accepting: AtomicBool,
}

impl Default for PendingTrayActionQueue {
    fn default() -> Self {
        Self {
            pending: Mutex::new(VecDeque::new()),
            accepting: AtomicBool::new(true),
        }
    }
}

const MAX_PENDING_TRAY_ACTIONS: usize = 32;

impl PendingTrayActionQueue {
    pub(crate) fn enqueue(&self, action: &'static str) -> Option<PendingTrayAction> {
        if !self.accepting.load(Ordering::Acquire) {
            return None;
        }
        let delivery = PendingTrayAction {
            id: uuid::Uuid::new_v4().to_string(),
            action: action.to_string(),
        };
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if !self.accepting.load(Ordering::Acquire) {
            return None;
        }
        if let Some(existing) = pending
            .back()
            .filter(|entry| !entry.attempted && entry.delivery.action == action)
        {
            return Some(existing.delivery.clone());
        }
        if pending.len() >= MAX_PENDING_TRAY_ACTIONS {
            // Drop the oldest unattempted non-pause action to keep the queue
            // bounded when a hidden webview is throttled.
            if let Some(pos) = pending
                .iter()
                .position(|entry| !entry.attempted && entry.delivery.action != "pause-all")
                .or_else(|| pending.iter().position(|entry| !entry.attempted))
            {
                pending.remove(pos);
            } else {
                return None;
            }
        }
        pending.push_back(PendingTrayActionEntry {
            delivery: delivery.clone(),
            attempted: false,
            execution: None,
        });
        Some(delivery)
    }

    pub(crate) fn peek(&self) -> Option<PendingTrayAction> {
        self.pending
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .front()
            .map(|entry| entry.delivery.clone())
    }

    pub(crate) fn claim(&self, id: &str) -> Result<TrayActionClaim, String> {
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let Some(entry) = pending.front_mut().filter(|entry| entry.delivery.id == id) else {
            return Err("tray action is no longer the pending action".to_string());
        };

        if let Some(execution) = &entry.execution {
            return Ok(TrayActionClaim {
                should_execute: false,
                execution: Some(execution.clone()),
            });
        }
        if entry.attempted {
            return Ok(TrayActionClaim {
                should_execute: false,
                execution: None,
            });
        }

        entry.attempted = true;
        Ok(TrayActionClaim {
            should_execute: true,
            execution: None,
        })
    }

    pub(crate) fn record_execution(
        &self,
        id: &str,
        execution: TrayActionExecution,
    ) -> Result<(), String> {
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let Some(entry) = pending.front_mut().filter(|entry| entry.delivery.id == id) else {
            return Err("tray action is no longer the pending action".to_string());
        };
        if !entry.attempted {
            return Err("tray action must be claimed before recording its result".to_string());
        }
        match &entry.execution {
            Some(recorded) if recorded != &execution => {
                Err("tray action result was already recorded".to_string())
            }
            Some(_) => Ok(()),
            None => {
                entry.execution = Some(execution);
                Ok(())
            }
        }
    }

    pub(crate) fn acknowledge(&self, id: &str) -> Option<PendingTrayActionEntry> {
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if pending
            .front()
            .is_some_and(|entry| entry.delivery.id == id && entry.attempted)
        {
            pending.pop_front()
        } else {
            None
        }
    }

    pub(crate) fn close_for_exit(&self) -> bool {
        self.accepting.store(false, Ordering::Release);
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        // Never start downloads, open Add modals, or flip speed limits during app quit.
        pending.retain(|entry| {
            entry.attempted
                || !matches!(
                    entry.delivery.action.as_str(),
                    "resume-all" | "add-from-clipboard" | "toggle-speed-limit"
                )
        });
        !pending.is_empty()
    }

    pub(crate) fn reopen_after_exit_rejected(&self) -> bool {
        self.accepting.store(true, Ordering::Release);
        !self
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .is_empty()
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct TrayMenuLabels {
    pub(crate) status: Option<String>,
    pub(crate) show: String,
    pub(crate) add_from_clipboard: String,
    pub(crate) toggle_speed_limit: String,
    pub(crate) pause_all: String,
    pub(crate) resume_all: String,
    pub(crate) quit: String,
}

impl Default for TrayMenuLabels {
    fn default() -> Self {
        Self::for_language("en")
    }
}

#[cfg(target_os = "macos")]
fn detect_os_system_locale() -> Option<String> {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::msg_send;
    use objc2_foundation::NSString;

    autoreleasepool(|_| {
        let cls = AnyClass::get(c"NSLocale")?;
        let langs: Option<Retained<AnyObject>> = unsafe { msg_send![cls, preferredLanguages] };
        let langs = langs?;
        let count: usize = unsafe { msg_send![&*langs, count] };
        if count == 0 {
            return None;
        }
        let first: Option<Retained<NSString>> = unsafe { msg_send![&*langs, objectAtIndex: 0usize] };
        first.map(|s| s.to_string()).filter(|s| !s.trim().is_empty())
    })
}

#[cfg(target_os = "windows")]
fn detect_os_system_locale() -> Option<String> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetUserDefaultLocaleName(lp_locale_name: *mut u16, cch_locale_name: i32) -> i32;
    }
    let mut buf = [0u16; 85];
    let len = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
    if len > 1 {
        let locale = String::from_utf16_lossy(&buf[..(len as usize - 1)]);
        if !locale.trim().is_empty() {
            return Some(locale);
        }
    }
    None
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn detect_os_system_locale() -> Option<String> {
    None
}

impl TrayMenuLabels {
    pub(crate) fn for_language(language: &str) -> Self {
        let resolved = if language.trim().eq_ignore_ascii_case("system") {
            ["LC_ALL", "LC_MESSAGES", "LANG"]
                .iter()
                .filter_map(|key| std::env::var(key).ok())
                .find(|value| !value.is_empty())
                .or_else(detect_os_system_locale)
                .unwrap_or_default()
        } else {
            language.to_string()
        };
        let primary = resolved
            .trim()
            .split(['-', '_', '.'])
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        match primary.as_str() {
            "zh" => Self {
                status: None,
                show: "显示 Firelink".to_string(),
                add_from_clipboard: "从剪贴板添加链接".to_string(),
                toggle_speed_limit: "切换限速".to_string(),
                pause_all: "全部暂停".to_string(),
                resume_all: "全部恢复".to_string(),
                quit: "退出 Firelink".to_string(),
            },
            "he" | "iw" => Self {
                status: None,
                show: "הצגת Firelink".to_string(),
                add_from_clipboard: "הוספת קישור מהלוח".to_string(),
                toggle_speed_limit: "הפעלה/כיבוי הגבלת מהירות".to_string(),
                pause_all: "השהיית הכל".to_string(),
                resume_all: "חידוש הכל".to_string(),
                quit: "יציאה מ-Firelink".to_string(),
            },
            "fa" => Self {
                status: None,
                show: "نمایش Firelink".to_string(),
                add_from_clipboard: "افزودن لینک از کلیپ‌بورد".to_string(),
                toggle_speed_limit: "تغییر وضعیت محدودیت سرعت".to_string(),
                pause_all: "توقف همه".to_string(),
                resume_all: "ادامه همه".to_string(),
                quit: "خروج از Firelink".to_string(),
            },
            "uk" => Self {
                status: None,
                show: "Показати Firelink".to_string(),
                add_from_clipboard: "Додати посилання з буфера".to_string(),
                toggle_speed_limit: "Перемкнути обмеження швидкості".to_string(),
                pause_all: "Призупинити всі".to_string(),
                resume_all: "Відновити всі".to_string(),
                quit: "Вийти з Firelink".to_string(),
            },
            "ru" => Self {
                status: None,
                show: "Показать Firelink".to_string(),
                add_from_clipboard: "Добавить ссылку из буфера".to_string(),
                toggle_speed_limit: "Переключить ограничение скорости".to_string(),
                pause_all: "Приостановить все".to_string(),
                resume_all: "Возобновить все".to_string(),
                quit: "Выйти из Firelink".to_string(),
            },
            _ => Self {
                status: None,
                show: "Show Firelink".to_string(),
                add_from_clipboard: "Add Link from Clipboard".to_string(),
                toggle_speed_limit: "Toggle Speed Limit".to_string(),
                pause_all: "Pause All".to_string(),
                resume_all: "Resume All".to_string(),
                quit: "Quit Firelink".to_string(),
            },
        }
    }
}

#[derive(Clone)]
pub(crate) struct TrayMenuHandles {
    pub(crate) status: Option<tauri::menu::MenuItem<tauri::Wry>>,
    pub(crate) show: tauri::menu::MenuItem<tauri::Wry>,
    pub(crate) add_from_clipboard: tauri::menu::MenuItem<tauri::Wry>,
    pub(crate) toggle_speed_limit: tauri::menu::MenuItem<tauri::Wry>,
    pub(crate) pause_all: tauri::menu::MenuItem<tauri::Wry>,
    pub(crate) resume_all: tauri::menu::MenuItem<tauri::Wry>,
    pub(crate) quit: tauri::menu::MenuItem<tauri::Wry>,
}

struct TrayMenuStateInner {
    labels: TrayMenuLabels,
    tooltip: Option<String>,
    handles: Option<TrayMenuHandles>,
}

pub(crate) struct TrayMenuLabelState(Mutex<TrayMenuStateInner>);

impl Default for TrayMenuLabelState {
    fn default() -> Self {
        Self(Mutex::new(TrayMenuStateInner {
            labels: TrayMenuLabels::default(),
            tooltip: None,
            handles: None,
        }))
    }
}

impl TrayMenuLabelState {
    pub(crate) fn current(&self) -> TrayMenuLabels {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .labels
            .clone()
    }

    pub(crate) fn replace(&self, labels: TrayMenuLabels) {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .labels = labels;
    }

    pub(crate) fn handles(&self) -> Option<TrayMenuHandles> {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .handles
            .clone()
    }

    pub(crate) fn set_handles(&self, handles: Option<TrayMenuHandles>) {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .handles = handles;
    }

    pub(crate) fn cached_tooltip(&self) -> Option<String> {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .tooltip
            .clone()
    }

    pub(crate) fn tooltip_matches(&self, next: &str) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .tooltip
            .as_deref()
            == Some(next)
    }

    pub(crate) fn set_tooltip(&self, next: String) {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .tooltip = Some(next);
    }

    #[cfg(test)]
    pub(crate) fn update_tooltip_if_changed(&self, next: String) -> bool {
        let mut guard = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if guard.tooltip.as_deref() == Some(next.as_str()) {
            return false;
        }
        guard.tooltip = Some(next);
        true
    }
}

#[cfg(test)]
mod pending_tray_action_tests {
    use super::{PendingTrayActionQueue, TrayActionExecution};
    use crate::validate_tray_menu_label;

    #[test]
    fn queued_actions_remain_ordered_until_the_front_action_is_acknowledged() {
        let queue = PendingTrayActionQueue::default();
        let pause = queue.enqueue("pause-all").unwrap();
        let resume = queue.enqueue("resume-all").unwrap();

        assert_eq!(queue.peek(), Some(pause.clone()));
        assert!(queue.claim(&pause.id).unwrap().should_execute);
        assert_eq!(queue.acknowledge("a-different-action"), None);
        assert_eq!(queue.peek(), Some(pause.clone()));
        assert_eq!(queue.acknowledge(&pause.id).unwrap().delivery, pause);
        assert_eq!(queue.peek(), Some(resume.clone()));
        assert!(queue.claim(&resume.id).unwrap().should_execute);
        assert_eq!(queue.acknowledge(&resume.id).unwrap().delivery, resume);
        assert_eq!(queue.peek(), None);
    }

    #[test]
    fn a_claim_is_single_use_and_a_recorded_result_survives_renderer_reload() {
        let queue = PendingTrayActionQueue::default();
        let pause = queue.enqueue("pause-all").unwrap();
        let result = TrayActionExecution {
            failed_count: 2,
            operation_failed: false,
            persistence_failed: true,
        };

        let first_claim = queue.claim(&pause.id).unwrap();
        assert!(first_claim.should_execute);
        assert_eq!(first_claim.execution, None);

        let duplicate_claim = queue.claim(&pause.id).unwrap();
        assert!(!duplicate_claim.should_execute);
        assert_eq!(duplicate_claim.execution, None);

        queue
            .record_execution(&pause.id, result.clone())
            .unwrap();
        // Recording the same result again is safe when an IPC response was lost.
        queue
            .record_execution(&pause.id, result.clone())
            .unwrap();
        let reloaded_claim = queue.claim(&pause.id).unwrap();
        assert!(!reloaded_claim.should_execute);
        assert_eq!(reloaded_claim.execution, Some(result.clone()));

        let acknowledged = queue.acknowledge(&pause.id).unwrap();
        assert_eq!(acknowledged.delivery, pause);
        assert_eq!(acknowledged.execution, Some(result));
        assert_eq!(queue.peek(), None);
    }

    #[test]
    fn an_attempt_without_a_recorded_result_cannot_be_replayed_or_acknowledged_without_a_claim() {
        let queue = PendingTrayActionQueue::default();
        let resume = queue.enqueue("resume-all").unwrap();

        assert_eq!(queue.acknowledge(&resume.id), None);
        assert!(queue.claim(&resume.id).unwrap().should_execute);
        let after_reload = queue.claim(&resume.id).unwrap();
        assert!(!after_reload.should_execute);
        assert_eq!(after_reload.execution, None);
        assert!(queue.acknowledge(&resume.id).unwrap().execution.is_none());
    }

    #[test]
    fn exit_barrier_keeps_pending_actions_queued_and_rejects_new_actions() {
        let queue = PendingTrayActionQueue::default();
        let pause = queue.enqueue("pause-all").unwrap();
        queue.enqueue("add-from-clipboard").unwrap();
        queue.enqueue("toggle-speed-limit").unwrap();
        queue.enqueue("resume-all").unwrap();

        assert!(queue.close_for_exit());
        assert_eq!(queue.enqueue("resume-all"), None);
        assert_eq!(queue.peek(), Some(pause.clone()));
        // Only pause-all survives close_for_exit; non-exit actions are discarded.
        assert!(queue.claim(&pause.id).unwrap().should_execute);
        assert_eq!(queue.acknowledge(&pause.id).unwrap().delivery, pause);
        assert_eq!(queue.peek(), None);

        assert!(!queue.reopen_after_exit_rejected());
        assert_eq!(queue.enqueue("resume-all").unwrap().action, "resume-all");
    }

    #[test]
    fn tray_tooltip_state_deduplicates_unchanged_updates() {
        let state = super::TrayMenuLabelState::default();
        assert!(state.update_tooltip_if_changed("Firelink".to_string()));
        assert!(!state.update_tooltip_if_changed("Firelink".to_string()));
        assert!(state.update_tooltip_if_changed("Firelink — 1 active · 2 MB/s".to_string()));
        assert!(!state.update_tooltip_if_changed("Firelink — 1 active · 2 MB/s".to_string()));
    }

    #[test]
    fn tray_menu_labels_are_bounded_and_printable() {
        assert!(validate_tray_menu_label("Pause All").is_ok());
        assert!(validate_tray_menu_label("  ").is_err());
        assert!(validate_tray_menu_label("line\nbreak").is_err());
        assert!(validate_tray_menu_label(&"x".repeat(97)).is_err());
    }

    #[test]
    fn pending_tray_action_queue_remains_bounded_and_preserves_pause_all() {
        let queue = PendingTrayActionQueue::default();
        let pause = queue.enqueue("pause-all").unwrap();
        for i in 0..80 {
            let action = if i % 2 == 0 {
                "toggle-speed-limit"
            } else {
                "add-from-clipboard"
            };
            assert!(queue.enqueue(action).is_some());
        }
        // Pause-all should still be retained at the front, and total count <= MAX_PENDING_TRAY_ACTIONS.
        assert_eq!(queue.peek(), Some(pause));
        let mut drained = 0usize;
        while let Some(next) = queue.peek() {
            assert!(queue.claim(&next.id).unwrap().should_execute);
            assert!(queue.acknowledge(&next.id).is_some());
            drained += 1;
        }
        assert_eq!(drained, super::MAX_PENDING_TRAY_ACTIONS);
    }
}
