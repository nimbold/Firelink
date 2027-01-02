use std::collections::{HashMap, HashSet};
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, watch};

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepLinkHandoff {
    pub urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub referer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<String>,
}

#[derive(Debug)]
pub enum DownloadCmd {
    CaptureUrls(Vec<String>),
    CaptureStructuredHandoff(DeepLinkHandoff),
    FrontendReady(bool),
}

#[derive(Clone, Debug, PartialEq)]
pub enum DownloadEvent {
    CapturedUrls(String),
    CapturedStructuredHandoff(DeepLinkHandoff),
}

#[derive(Clone)]
pub struct DownloadCoordinator {
    tx: mpsc::Sender<Vec<String>>,
    structured_tx: mpsc::Sender<DeepLinkHandoff>,
    frontend_ready: watch::Sender<bool>,
    // Track renderer readiness and shutdown suspension independently so a
    // rejected shutdown unconditionally restores delivery without requiring
    // the renderer to re-emit `set_frontend_ready(true)`.
    frontend_readiness_state: std::sync::Arc<std::sync::Mutex<(bool, bool)>>,
    media_tx: mpsc::Sender<MediaCmd>,
    media_registration: std::sync::Arc<tokio::sync::Mutex<MediaRegistrationState>>,
    live_finalize_requests: std::sync::Arc<std::sync::Mutex<HashSet<(String, u64)>>>,
}

#[derive(Default)]
struct MediaRegistrationState {
    closed: bool,
    rejected_during_shutdown: HashSet<(String, u64)>,
    active: HashSet<(String, u64)>,
    interrupted_during_shutdown: HashSet<(String, u64)>,
}

impl DownloadCoordinator {
    pub fn spawn(app_handle: AppHandle) -> Self {
        Self::spawn_with_events(CoordinatorEventSink::Tauri(app_handle))
    }

    pub fn spawn_headless() -> (Self, mpsc::UnboundedReceiver<DownloadEvent>) {
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        (
            Self::spawn_with_events(CoordinatorEventSink::Headless(event_tx)),
            event_rx,
        )
    }

    fn spawn_with_events(events: CoordinatorEventSink) -> Self {
        let (tx, rx) = mpsc::channel(128);
        let (structured_tx, structured_rx) = mpsc::channel(64);
        let (media_tx, media_rx) = mpsc::channel(32);
        let (frontend_ready, readiness) = watch::channel(false);
        tauri::async_runtime::spawn(run_coordinator(
            events,
            rx,
            structured_rx,
            media_rx,
            readiness,
        ));
        Self {
            tx,
            structured_tx,
            frontend_ready,
            frontend_readiness_state: std::sync::Arc::new(std::sync::Mutex::new((false, false))),
            media_tx,
            media_registration: std::sync::Arc::new(tokio::sync::Mutex::new(
                MediaRegistrationState::default(),
            )),
            live_finalize_requests: std::sync::Arc::new(std::sync::Mutex::new(HashSet::new())),
        }
    }

    pub async fn send(&self, command: DownloadCmd) -> Result<(), String> {
        match command {
            DownloadCmd::CaptureUrls(urls) => self
                .tx
                .send(urls)
                .await
                .map_err(|_| "download coordinator is unavailable".to_string()),
            DownloadCmd::CaptureStructuredHandoff(payload) => self
                .structured_tx
                .send(payload)
                .await
                .map_err(|_| "download coordinator is unavailable".to_string()),
            DownloadCmd::FrontendReady(ready) => self.set_frontend_ready(ready),
        }
    }

    pub(crate) fn readiness(&self) -> watch::Receiver<bool> {
        self.frontend_ready.subscribe()
    }

    // Navigating away must revoke delivery synchronously, even with a full
    // command queue. A queued wakeup always observes the latest document.
    pub(crate) fn set_frontend_ready(&self, ready: bool) -> Result<(), String> {
        let effective = {
            let mut state = self
                .frontend_readiness_state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.0 = ready;
            state.0 && !state.1
        };
        self.frontend_ready
            .send(effective)
            .map_err(|_| "download coordinator is unavailable".to_string())
    }

    pub(crate) fn pause_frontend_delivery_for_shutdown(&self) {
        let mut state = self
            .frontend_readiness_state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.1 = true;
        let _ = self.frontend_ready.send(false);
    }

    pub(crate) fn resume_frontend_delivery_after_shutdown_rejection(&self) {
        let effective = {
            let mut state = self
                .frontend_readiness_state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.1 = false;
            state.0
        };
        let _ = self.frontend_ready.send(effective);
    }

    pub async fn register_media(
        &self,
        id: String,
        lifecycle_generation: u64,
    ) -> Result<watch::Receiver<bool>, String> {
        let mut registration = self.media_registration.lock().await;
        if registration.closed {
            registration
                .rejected_during_shutdown
                .insert((id, lifecycle_generation));
            let (_cancel_tx, cancel_rx) = watch::channel(true);
            return Ok(cancel_rx);
        }
        let (cancel_tx, cancel_rx) = watch::channel(false);
        self.media_tx
            .send(MediaCmd::Register {
                id: id.clone(),
                lifecycle_generation,
                cancel_tx,
            })
            .await
            .map_err(|_| "download coordinator is unavailable".to_string())?;
        registration.active.insert((id, lifecycle_generation));
        drop(registration);
        Ok(cancel_rx)
    }

    /// Close media registration, cancel each active producer, and wait until
    /// every accepted media runner has completed its terminal path.
    pub async fn cancel_active_media_for_shutdown(&self) -> Result<Vec<(String, u64)>, String> {
        let mut registration = self.media_registration.lock().await;
        registration.closed = true;
        let active = registration.active.iter().cloned().collect::<Vec<_>>();
        registration
            .interrupted_during_shutdown
            .extend(active.iter().cloned());
        let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();
        if self
            .media_tx
            .send(MediaCmd::CancelAllForShutdown { ack: ack_tx })
            .await
            .is_err()
        {
            registration.closed = false;
            return Err("download coordinator is unavailable".to_string());
        }
        drop(registration);
        let interrupted = ack_rx
            .await
            .map_err(|_| "media runners stopped before shutdown cancellation completed".to_string())?;
        // Keep interrupted registrations durable until `reopen_media_registration`
        // drains them. A concurrent or retried shutdown may have outlived the
        // first caller's deadline; it must not lose the only recovery IDs when
        // the original caller is dropped before it can publish them.
        Ok(interrupted)
    }

    pub async fn reopen_media_registration(&self) -> Vec<(String, u64)> {
        let mut registration = self.media_registration.lock().await;
        registration.closed = false;
        let mut rejected = registration
            .rejected_during_shutdown
            .drain()
            .collect::<Vec<_>>();
        rejected.extend(registration.interrupted_during_shutdown.drain());
        rejected.sort();
        rejected.dedup();
        rejected
    }

    pub async fn pause_media_with_ack(
        &self,
        id: String,
        lifecycle_generation: u64,
        ack: tokio::sync::oneshot::Sender<bool>,
    ) -> Result<(), String> {
        self.media_tx
            .send(MediaCmd::PauseWithAck {
                id,
                lifecycle_generation,
                ack,
            })
            .await
            .map_err(|_| "download coordinator is unavailable".to_string())
    }

    pub async fn finalize_live_media_with_ack(
        &self,
        id: String,
        lifecycle_generation: u64,
        ack: tokio::sync::oneshot::Sender<bool>,
    ) -> Result<(), String> {
        {
            let mut requests = self
                .live_finalize_requests
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            requests.insert((id.clone(), lifecycle_generation));
        }
        let send_res = self
            .media_tx
            .send(MediaCmd::PauseWithAck {
                id: id.clone(),
                lifecycle_generation,
                ack,
            })
            .await
            .map_err(|_| "download coordinator is unavailable".to_string());
        if send_res.is_err() {
            let mut requests = self
                .live_finalize_requests
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            requests.remove(&(id, lifecycle_generation));
        }
        send_res
    }

    pub fn take_live_finalize_request(&self, id: &str, lifecycle_generation: u64) -> bool {
        let mut requests = self
            .live_finalize_requests
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        requests.remove(&(id.to_string(), lifecycle_generation))
    }

    pub async fn finish_media(&self, id: String, lifecycle_generation: u64) {
        self.finish_media_with_shutdown_outcome(id, lifecycle_generation, false)
            .await;
    }

    pub async fn finish_media_with_shutdown_outcome(
        &self,
        id: String,
        lifecycle_generation: u64,
        shutdown_interrupted: bool,
    ) {
        {
            let mut requests = self
                .live_finalize_requests
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            requests.remove(&(id.clone(), lifecycle_generation));
        }
        {
            let mut registration = self.media_registration.lock().await;
            let key = (id.clone(), lifecycle_generation);
            registration.active.remove(&key);
            if shutdown_interrupted && registration.closed {
                registration.interrupted_during_shutdown.insert(key);
            } else {
                // A shutdown timeout may have provisionally marked every
                // active runner as interrupted before its Finished message
                // was observed. A runner that completes normally must retire
                // that marker or the next startup will report false recovery.
                registration.interrupted_during_shutdown.remove(&key);
            }
        }
        let _ = self
            .media_tx
            .send(MediaCmd::Finished {
                id,
                lifecycle_generation,
                shutdown_interrupted,
            })
            .await;
    }
}

#[derive(Clone)]
enum CoordinatorEventSink {
    Tauri(AppHandle),
    Headless(mpsc::UnboundedSender<DownloadEvent>),
}

impl CoordinatorEventSink {
    fn emit_captured_urls(&self, payload: String) -> bool {
        match self {
            Self::Tauri(app_handle) => app_handle.emit("deep-link-add-download", payload).is_ok(),
            Self::Headless(event_tx) => event_tx.send(DownloadEvent::CapturedUrls(payload)).is_ok(),
        }
    }

    fn emit_structured_handoff(&self, payload: DeepLinkHandoff) -> bool {
        match self {
            Self::Tauri(app_handle) => app_handle
                .emit("deep-link-add-download-context", payload)
                .is_ok(),
            Self::Headless(event_tx) => event_tx
                .send(DownloadEvent::CapturedStructuredHandoff(payload))
                .is_ok(),
        }
    }
}

enum MediaCmd {
    Register {
        id: String,
        lifecycle_generation: u64,
        cancel_tx: watch::Sender<bool>,
    },
    PauseWithAck {
        id: String,
        lifecycle_generation: u64,
        ack: tokio::sync::oneshot::Sender<bool>,
    },
    Finished {
        id: String,
        lifecycle_generation: u64,
        shutdown_interrupted: bool,
    },
    CancelAllForShutdown {
        ack: tokio::sync::oneshot::Sender<Vec<(String, u64)>>,
    },
}

struct PendingMediaShutdown {
    remaining: HashSet<(String, u64)>,
    interrupted: Vec<(String, u64)>,
    ack: tokio::sync::oneshot::Sender<Vec<(String, u64)>>,
}

async fn run_coordinator(
    events: CoordinatorEventSink,
    mut command_rx: mpsc::Receiver<Vec<String>>,
    mut structured_rx: mpsc::Receiver<DeepLinkHandoff>,
    mut media_rx: mpsc::Receiver<MediaCmd>,
    mut frontend_ready: watch::Receiver<bool>,
) {
    let mut active_media = HashMap::<String, (u64, watch::Sender<bool>)>::new();
    let mut cancelled_media_generations = HashMap::<String, u64>::new();
    let mut pending_media_acks =
        HashMap::<(String, u64), tokio::sync::oneshot::Sender<bool>>::new();
    let mut pending_shutdown: Option<PendingMediaShutdown> = None;
    let mut pending_captured_urls = Vec::<String>::new();
    let mut pending_structured_handoffs = Vec::<DeepLinkHandoff>::new();
    let mut readiness_open = true;
    let mut command_open = true;
    let mut structured_open = true;
    let mut media_open = true;

    while command_open || structured_open || media_open {
        tokio::select! {
            command = command_rx.recv(), if command_open => {
                match command {
                    Some(urls) => append_unique_urls(&mut pending_captured_urls, urls),
                    None => command_open = false,
                }
            }
            handoff = structured_rx.recv(), if structured_open => {
                match handoff {
                    Some(payload) => {
                        if pending_structured_handoffs.len() < 64 {
                            pending_structured_handoffs.push(payload);
                        }
                    }
                    None => structured_open = false,
                }
            }
            result = frontend_ready.changed(), if readiness_open => {
                readiness_open = result.is_ok();
            }
            command = media_rx.recv(), if media_open => {
                match command {
                    Some(command) => match command {
                    MediaCmd::Register { id, lifecycle_generation, cancel_tx } => {
                        if active_media
                            .get(&id)
                            .is_some_and(|(generation, _)| *generation > lifecycle_generation)
                        {
                            let _ = cancel_tx.send(true);
                            continue;
                        }
                        let pending_cancel = cancelled_media_generations.get(&id).copied();
                        if pending_cancel.is_some_and(|generation| generation < lifecycle_generation) {
                            cancelled_media_generations.remove(&id);
                        }
                        let cancelled = pending_cancel.is_some_and(|generation| generation >= lifecycle_generation);
                        if let Some((_, previous)) = active_media.insert(id.clone(), (lifecycle_generation, cancel_tx)) {
                            let _ = previous.send(true);
                        }
                        if cancelled {
                            if let Some((_, cancel_tx)) = active_media.get(&id) {
                                let _ = cancel_tx.send(true);
                            }
                            if pending_cancel == Some(lifecycle_generation) {
                                cancelled_media_generations.remove(&id);
                            }
                        }
                    }
                    MediaCmd::PauseWithAck { id, lifecycle_generation, ack } => {
                        if active_media.get(&id).is_some_and(|(generation, _)| *generation == lifecycle_generation) {
                            if let Some((_, cancel_tx)) = active_media.remove(&id) {
                                let _ = cancel_tx.send(true);
                                pending_media_acks.insert((id, lifecycle_generation), ack);
                            }
                        } else {
                            cancelled_media_generations
                                .entry(id)
                                .and_modify(|generation| *generation = (*generation).max(lifecycle_generation))
                                .or_insert(lifecycle_generation);
                            // No runner was registered for this generation.
                            // The caller may retire the cancellation tombstone
                            // while it still owns the per-download lock.
                            let _ = ack.send(false);
                        }
                    }
                    MediaCmd::Finished { id, lifecycle_generation, shutdown_interrupted } => {
                        if active_media.get(&id).is_some_and(|(generation, _)| *generation == lifecycle_generation) {
                            active_media.remove(&id);
                        }
                        if let Some(ack) =
                            pending_media_acks.remove(&(id.clone(), lifecycle_generation))
                        {
                            // A pending acknowledgement means the runner was
                            // registered and has now observed cancellation.
                            let _ = ack.send(true);
                        }
                        if cancelled_media_generations
                            .get(&id)
                            .is_some_and(|generation| *generation <= lifecycle_generation)
                        {
                            cancelled_media_generations.remove(&id);
                        }
                        if let Some(waiting) = pending_shutdown.as_mut() {
                            waiting
                                .remaining
                                .remove(&(id.clone(), lifecycle_generation));
                            if shutdown_interrupted {
                                waiting
                                    .interrupted
                                    .push((id.clone(), lifecycle_generation));
                            }
                            if waiting.remaining.is_empty() {
                                if let Some(completed) = pending_shutdown.take() {
                                    let mut interrupted = completed.interrupted;
                                    interrupted.sort();
                                    let _ = completed.ack.send(interrupted);
                                }
                            }
                        }
                    }
                    MediaCmd::CancelAllForShutdown { ack } => {
                        let mut candidates = active_media
                            .iter()
                            .map(|(id, (generation, _))| (id.clone(), *generation))
                            .collect::<Vec<_>>();
                        candidates.sort();
                        let remaining = candidates.iter().cloned().collect::<HashSet<_>>();
                        for (_, cancel_tx) in active_media.values() {
                            let _ = cancel_tx.send(true);
                        }
                        if remaining.is_empty() {
                            let _ = ack.send(Vec::new());
                        } else {
                            pending_shutdown = Some(PendingMediaShutdown {
                                interrupted: Vec::new(),
                                remaining,
                                ack,
                            });
                        }
                    }
                    },
                    None => media_open = false,
                }
                continue;
            }
        }
        let ready = readiness_open && *frontend_ready.borrow_and_update();
        if ready
            && !pending_captured_urls.is_empty()
            && events.emit_captured_urls(pending_captured_urls.join("\n"))
        {
            pending_captured_urls.clear();
        }
        if ready && !pending_structured_handoffs.is_empty() {
            let mut remaining = Vec::new();
            for payload in pending_structured_handoffs.drain(..) {
                if !events.emit_structured_handoff(payload.clone()) {
                    remaining.push(payload);
                }
            }
            pending_structured_handoffs = remaining;
        }
    }

    for (_, (_, cancel_tx)) in active_media {
        let _ = cancel_tx.send(true);
    }
}

fn append_unique_urls(target: &mut Vec<String>, urls: Vec<String>) {
    let mut seen = target.iter().cloned().collect::<HashSet<_>>();
    target.extend(urls.into_iter().filter(|url| seen.insert(url.clone())));
}

pub(crate) fn format_speed(bytes_per_second: f64) -> String {
    if bytes_per_second >= 1024.0 * 1024.0 {
        format!("{:.1} MB/s", bytes_per_second / (1024.0 * 1024.0))
    } else if bytes_per_second >= 1024.0 {
        format!("{:.1} KB/s", bytes_per_second / 1024.0)
    } else {
        format!("{bytes_per_second:.0} B/s")
    }
}

pub(crate) fn format_size(bytes: f64) -> String {
    if bytes >= 1024.0 * 1024.0 * 1024.0 {
        format!("{:.2} GB", bytes / (1024.0 * 1024.0 * 1024.0))
    } else if bytes >= 1024.0 * 1024.0 {
        format!("{:.1} MB", bytes / (1024.0 * 1024.0))
    } else if bytes >= 1024.0 {
        format!("{:.1} KB", bytes / 1024.0)
    } else {
        format!("{bytes:.0} B")
    }
}

pub(crate) fn format_duration(seconds: f64) -> String {
    if seconds >= 3600.0 {
        format!("{:.0}h {:.0}m", seconds / 3600.0, (seconds % 3600.0) / 60.0)
    } else if seconds >= 60.0 {
        format!("{:.0}m {:.0}s", seconds / 60.0, seconds % 60.0)
    } else {
        format!("{seconds:.0}s")
    }
}

#[cfg(test)]
mod tests {
    use super::{CoordinatorEventSink, DownloadCmd, DownloadCoordinator, DownloadEvent};
    use tokio::sync::mpsc;
    use std::time::Duration;

    #[tokio::test]
    async fn coordinator_exits_when_both_command_channels_close() {
        let (event_tx, _event_rx) = mpsc::unbounded_channel();
        let (command_tx, command_rx) = mpsc::channel(1);
        let (structured_tx, structured_rx) = mpsc::channel(1);
        let (media_tx, media_rx) = mpsc::channel(1);
        let coordinator = tokio::spawn(super::run_coordinator(
            CoordinatorEventSink::Headless(event_tx),
            command_rx,
            structured_rx,
            media_rx,
            tokio::sync::watch::channel(false).1,
        ));

        drop(command_tx);
        drop(structured_tx);
        drop(media_tx);

        tokio::time::timeout(Duration::from_secs(1), coordinator)
            .await
            .expect("coordinator did not exit after both channels closed")
            .expect("coordinator task panicked");
    }

    #[tokio::test]
    async fn buffers_captured_urls_until_frontend_is_ready() {
        let (coordinator, mut events) = DownloadCoordinator::spawn_headless();
        coordinator
            .send(DownloadCmd::CaptureUrls(vec![
                "https://example.com/startup.zip".to_string(),
            ]))
            .await
            .unwrap();

        assert!(
            tokio::time::timeout(Duration::from_millis(20), events.recv())
                .await
                .is_err()
        );

        coordinator
            .send(DownloadCmd::FrontendReady(true))
            .await
            .unwrap();

        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), events.recv())
                .await
                .unwrap()
                .unwrap(),
            DownloadEvent::CapturedUrls("https://example.com/startup.zip".to_string())
        );
    }

    #[tokio::test]
    async fn reload_revokes_queued_readiness_and_retains_links_for_the_next_document() {
        let (coordinator, mut events) = DownloadCoordinator::spawn_headless();
        let browser = coordinator.readiness();
        coordinator.set_frontend_ready(true).unwrap();
        assert!(*browser.borrow());
        coordinator.set_frontend_ready(false).unwrap();
        assert!(!*browser.borrow());
        coordinator
            .send(DownloadCmd::CaptureUrls(vec!["first".into(), "second".into()]))
            .await
            .unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(30), events.recv()).await.is_err());
        coordinator.set_frontend_ready(true).unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), events.recv()).await.unwrap(),
            Some(DownloadEvent::CapturedUrls("first\nsecond".to_string()))
        );
        coordinator.set_frontend_ready(true).unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(30), events.recv()).await.is_err());
    }

    #[tokio::test]
    async fn stale_media_finish_cannot_remove_a_newer_lifecycle() {
        let (coordinator, _events) = DownloadCoordinator::spawn_headless();
        let mut old_cancel = coordinator.register_media("same-id".to_string(), 1).await.unwrap();
        let mut new_cancel = coordinator.register_media("same-id".to_string(), 2).await.unwrap();

        tokio::time::timeout(Duration::from_secs(1), old_cancel.changed())
            .await
            .unwrap()
            .unwrap();
        coordinator.finish_media("same-id".to_string(), 1).await;

        let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();
        coordinator
            .pause_media_with_ack("same-id".to_string(), 2, ack_tx)
            .await
            .unwrap();
        coordinator.finish_media("same-id".to_string(), 2).await;
        tokio::time::timeout(Duration::from_secs(1), ack_rx)
            .await
            .unwrap()
            .unwrap();
        assert!(*new_cancel.borrow_and_update());
    }

    #[tokio::test]
    async fn pause_before_media_registration_cancels_the_late_lifecycle() {
        let (coordinator, _events) = DownloadCoordinator::spawn_headless();
        let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();

        coordinator
            .pause_media_with_ack("late-media".to_string(), 7, ack_tx)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(1), ack_rx)
            .await
            .unwrap()
            .unwrap();

        let mut cancel_rx = coordinator
            .register_media("late-media".to_string(), 7)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            while !*cancel_rx.borrow_and_update() {
                cancel_rx.changed().await.unwrap();
            }
        })
        .await
        .expect("late media registration was not cancelled");
    }

    #[tokio::test]
    async fn unregistered_media_pause_tombstone_can_be_reconciled() {
        let (coordinator, _events) = DownloadCoordinator::spawn_headless();
        let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();

        coordinator
            .pause_media_with_ack("abandoned-media".to_string(), 9, ack_tx)
            .await
            .unwrap();
        assert!(!ack_rx.await.unwrap());

        // Once the queue lifecycle is invalidated under its control lock,
        // it can retire the tombstone without allowing a late runner to
        // start. A later registration must therefore remain uncancelled.
        coordinator
            .finish_media("abandoned-media".to_string(), 9)
            .await;
        let cancel_rx = coordinator
            .register_media("abandoned-media".to_string(), 9)
            .await
            .unwrap();
        assert!(!*cancel_rx.borrow());
    }

    #[tokio::test]
    async fn stale_media_registration_cannot_replace_a_newer_lifecycle() {
        let (coordinator, _events) = DownloadCoordinator::spawn_headless();
        let mut new_cancel = coordinator
            .register_media("same-id".to_string(), 2)
            .await
            .unwrap();
        let mut old_cancel = coordinator
            .register_media("same-id".to_string(), 1)
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(1), old_cancel.changed())
            .await
            .unwrap()
            .unwrap();
        assert!(*old_cancel.borrow_and_update());

        let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();
        coordinator
            .pause_media_with_ack("same-id".to_string(), 2, ack_tx)
            .await
            .unwrap();
        coordinator.finish_media("same-id".to_string(), 2).await;
        tokio::time::timeout(Duration::from_secs(1), ack_rx)
            .await
            .unwrap()
            .unwrap();
        assert!(*new_cancel.borrow_and_update());
    }

    #[tokio::test]
    async fn media_pause_ack_is_preserved_across_lifecycle_replacement() {
        let (coordinator, _events) = DownloadCoordinator::spawn_headless();
        let _old_cancel = coordinator
            .register_media("same-id".to_string(), 1)
            .await
            .unwrap();
        let (old_ack_tx, old_ack_rx) = tokio::sync::oneshot::channel();
        coordinator
            .pause_media_with_ack("same-id".to_string(), 1, old_ack_tx)
            .await
            .unwrap();

        let _new_cancel = coordinator
            .register_media("same-id".to_string(), 2)
            .await
            .unwrap();
        let (new_ack_tx, new_ack_rx) = tokio::sync::oneshot::channel();
        coordinator
            .pause_media_with_ack("same-id".to_string(), 2, new_ack_tx)
            .await
            .unwrap();

        coordinator.finish_media("same-id".to_string(), 1).await;
        tokio::time::timeout(Duration::from_secs(1), old_ack_rx)
            .await
            .unwrap()
            .unwrap();
        coordinator.finish_media("same-id".to_string(), 2).await;
        tokio::time::timeout(Duration::from_secs(1), new_ack_rx)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn shutdown_cancels_and_drains_active_media_before_reopening_registration() {
        let (coordinator, _events) = DownloadCoordinator::spawn_headless();
        let mut cancel_rx = coordinator
            .register_media("shutdown-media".to_string(), 17)
            .await
            .unwrap();
        let mut completed_cancel_rx = coordinator
            .register_media("completed-media".to_string(), 20)
            .await
            .unwrap();
        let shutdown_coordinator = coordinator.clone();
        let shutdown = tokio::spawn(async move {
            shutdown_coordinator
                .cancel_active_media_for_shutdown()
                .await
        });

        tokio::time::timeout(Duration::from_secs(1), async {
            while !*cancel_rx.borrow_and_update() {
                cancel_rx.changed().await.unwrap();
            }
        })
        .await
        .expect("shutdown did not cancel the active media runner");
        tokio::time::timeout(Duration::from_secs(1), async {
            while !*completed_cancel_rx.borrow_and_update() {
                completed_cancel_rx.changed().await.unwrap();
            }
        })
        .await
        .expect("shutdown did not notify the finishing media runner");
        assert!(!shutdown.is_finished(), "shutdown must wait for runner cleanup");

        coordinator
            .finish_media_with_shutdown_outcome("completed-media".to_string(), 20, false)
            .await;
        coordinator
            .finish_media_with_shutdown_outcome("shutdown-media".to_string(), 17, true)
            .await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), shutdown)
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            vec![("shutdown-media".to_string(), 17)]
        );

        let late_registration = coordinator
            .register_media("late-media".to_string(), 18)
            .await
            .unwrap();
        assert!(*late_registration.borrow());

        assert_eq!(
            coordinator.reopen_media_registration().await,
            vec![
                ("late-media".to_string(), 18),
                ("shutdown-media".to_string(), 17)
            ]
        );
        let reopened_registration = coordinator
            .register_media("reopened-media".to_string(), 19)
            .await
            .unwrap();
        assert!(!*reopened_registration.borrow());
        coordinator
            .finish_media("reopened-media".to_string(), 19)
            .await;
    }

    #[tokio::test]
    async fn normal_media_finish_clears_provisional_marker_after_shutdown_timeout() {
        let (coordinator, _events) = DownloadCoordinator::spawn_headless();
        let mut cancel_rx = coordinator
            .register_media("completed-media".to_string(), 31)
            .await
            .unwrap();
        let shutdown_coordinator = coordinator.clone();
        let shutdown = tokio::spawn(async move {
            shutdown_coordinator.cancel_active_media_for_shutdown().await
        });

        tokio::time::timeout(Duration::from_secs(1), async {
            while !*cancel_rx.borrow_and_update() {
                cancel_rx.changed().await.unwrap();
            }
        })
        .await
        .expect("shutdown did not cancel the active media runner");

        // The real shutdown path can time out while this runner is still
        // completing cleanup. Dropping the waiter leaves its provisional
        // marker for Finished to reconcile.
        shutdown.abort();
        let _ = shutdown.await;
        coordinator
            .finish_media_with_shutdown_outcome("completed-media".to_string(), 31, false)
            .await;

        assert!(coordinator.reopen_media_registration().await.is_empty());
    }

    #[tokio::test]
    async fn interrupted_media_ids_survive_a_timed_out_shutdown_caller() {
        let (coordinator, _events) = DownloadCoordinator::spawn_headless();
        let mut cancel_rx = coordinator
            .register_media("interrupted-media".to_string(), 32)
            .await
            .unwrap();
        let shutdown_coordinator = coordinator.clone();
        let shutdown = tokio::spawn(async move {
            shutdown_coordinator.cancel_active_media_for_shutdown().await
        });

        tokio::time::timeout(Duration::from_secs(1), async {
            while !*cancel_rx.borrow_and_update() {
                cancel_rx.changed().await.unwrap();
            }
        })
        .await
        .expect("shutdown did not cancel the active media runner");

        // The absolute exit deadline can drop the caller while the actor still
        // waits for this runner's cleanup result.
        shutdown.abort();
        let _ = shutdown.await;
        coordinator
            .finish_media_with_shutdown_outcome("interrupted-media".to_string(), 32, true)
            .await;

        assert!(coordinator
            .cancel_active_media_for_shutdown()
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            coordinator.reopen_media_registration().await,
            vec![("interrupted-media".to_string(), 32)]
        );
    }

    #[tokio::test]
    async fn pause_and_resume_frontend_delivery_for_shutdown_preserves_readiness() {
        let (coordinator, mut events) = DownloadCoordinator::spawn_headless();
        let ready = coordinator.readiness();
        coordinator.set_frontend_ready(true).unwrap();
        assert!(*ready.borrow());

        coordinator.pause_frontend_delivery_for_shutdown();
        assert!(!*ready.borrow());
        coordinator
            .send(DownloadCmd::CaptureUrls(vec![
                "https://example.com/queued-during-shutdown.zip".to_string(),
            ]))
            .await
            .unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(30), events.recv())
            .await
            .is_err());

        coordinator.resume_frontend_delivery_after_shutdown_rejection();
        assert!(*ready.borrow());
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), events.recv())
                .await
                .unwrap(),
            Some(DownloadEvent::CapturedUrls(
                "https://example.com/queued-during-shutdown.zip".to_string()
            ))
        );
    }
}
