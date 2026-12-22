use firelink_lib::queue::{
    Aria2RecreateOutcome, Aria2RefreshOutcome, QueueManager, QueuedTask, SidecarSpawner,
    SpawnPayload, TaskKind, MEDIA_RUN_CANCELLED,
};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::test::{mock_builder, mock_context, noop_assets};
use tauri::Listener;
use tokio::time::timeout;

/// A fake spawner that records calls and lets tests gate sidecar lifetime.
struct CountingSpawner {
    add_uri_calls: AtomicUsize,
    media_calls: AtomicUsize,
    speed_limit_calls: AtomicUsize,
    last_speed_limit: std::sync::Mutex<Option<String>>,
    torrent_upload_limit_calls: AtomicUsize,
    last_torrent_upload_limit: std::sync::Mutex<Option<String>>,
    block_torrent_upload_limit: std::sync::atomic::AtomicBool,
    torrent_upload_limit_started: tokio::sync::Notify,
    torrent_upload_limit_release: tokio::sync::Notify,
    torrent_peer_options_calls: AtomicUsize,
    last_torrent_peer_options: std::sync::Mutex<Option<(u32, String)>>,
    block_torrent_peer_options: std::sync::atomic::AtomicBool,
    torrent_peer_options_started: tokio::sync::Notify,
    torrent_peer_options_release: tokio::sync::Notify,
    add_speed_limits: std::sync::Mutex<Vec<Option<String>>>,
    add_peer_options: std::sync::Mutex<Vec<(Option<u32>, Option<String>)>>,
    add_transfer_context: std::sync::Mutex<Vec<(Option<String>, Option<String>, Option<i32>)>>,
    block_speed_limit: std::sync::atomic::AtomicBool,
    speed_limit_started: tokio::sync::Notify,
    speed_limit_release: tokio::sync::Notify,
}

struct DelayedAria2Spawner {
    gid_tx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    add_uri_calls: AtomicUsize,
    remove_uri_calls: AtomicUsize,
}

struct GatedAria2Spawner {
    add_uri_started: tokio::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    release_add_uri: tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    add_uri_calls: AtomicUsize,
}

struct BlockingAria2Spawner {
    first_started: tokio::sync::Notify,
    second_started: tokio::sync::Notify,
    release_first: tokio::sync::Notify,
    add_uri_calls: AtomicUsize,
}

struct FailFirstAria2Spawner {
    add_uri_calls: AtomicUsize,
    fail_first: std::sync::atomic::AtomicBool,
}

struct RefreshOutcomeSpawner {
    outcome: Aria2RefreshOutcome,
    refresh_calls: AtomicUsize,
}

struct RecreateSpawner {
    recreate_calls: AtomicUsize,
    remove_calls: AtomicUsize,
    recreate_started: tokio::sync::Notify,
    release_recreate: tokio::sync::Notify,
    block_recreate: std::sync::atomic::AtomicBool,
    outcome: std::sync::Mutex<Aria2RecreateOutcome>,
}

impl RecreateSpawner {
    fn new(block_recreate: bool) -> Self {
        Self {
            recreate_calls: AtomicUsize::new(0),
            remove_calls: AtomicUsize::new(0),
            recreate_started: tokio::sync::Notify::new(),
            release_recreate: tokio::sync::Notify::new(),
            block_recreate: std::sync::atomic::AtomicBool::new(block_recreate),
            outcome: std::sync::Mutex::new(Aria2RecreateOutcome::NewGid(
                "gid-recreate-new".to_string(),
            )),
        }
    }

    fn set_outcome(&self, outcome: Aria2RecreateOutcome) {
        *self.outcome.lock().unwrap() = outcome;
    }
}

impl FailFirstAria2Spawner {
    fn new() -> Self {
        Self {
            add_uri_calls: AtomicUsize::new(0),
            fail_first: std::sync::atomic::AtomicBool::new(true),
        }
    }
}

impl DelayedAria2Spawner {
    fn new(gid_tx: tokio::sync::oneshot::Sender<()>) -> Self {
        Self {
            gid_tx: tokio::sync::Mutex::new(Some(gid_tx)),
            add_uri_calls: AtomicUsize::new(0),
            remove_uri_calls: AtomicUsize::new(0),
        }
    }
}

impl GatedAria2Spawner {
    fn new(
        add_uri_started: tokio::sync::oneshot::Sender<()>,
        release_add_uri: tokio::sync::oneshot::Receiver<()>,
    ) -> Self {
        Self {
            add_uri_started: tokio::sync::Mutex::new(Some(add_uri_started)),
            release_add_uri: tokio::sync::Mutex::new(Some(release_add_uri)),
            add_uri_calls: AtomicUsize::new(0),
        }
    }
}

impl BlockingAria2Spawner {
    fn new() -> Self {
        Self {
            first_started: tokio::sync::Notify::new(),
            second_started: tokio::sync::Notify::new(),
            release_first: tokio::sync::Notify::new(),
            add_uri_calls: AtomicUsize::new(0),
        }
    }
}

#[async_trait::async_trait]
impl SidecarSpawner for BlockingAria2Spawner {
    async fn add_uri(&self, _id: &str, _payload: &SpawnPayload) -> Result<String, String> {
        let call = self.add_uri_calls.fetch_add(1, Ordering::SeqCst) + 1;
        match call {
            1 => {
                self.first_started.notify_one();
                self.release_first.notified().await;
                Ok("gid-first".to_string())
            }
            2 => {
                self.second_started.notify_one();
                Ok("gid-second".to_string())
            }
            _ => Ok(format!("gid-{call}")),
        }
    }

    async fn remove_uri(&self, _gid: &str) -> Result<(), String> {
        Ok(())
    }

    async fn run_media(
        &self,
        _id: &str,
        _payload: &SpawnPayload,
        _generation: u64,
    ) -> Result<(), String> {
        unreachable!("media is not used by blocking aria2 tests")
    }
}

#[async_trait::async_trait]
impl SidecarSpawner for DelayedAria2Spawner {
    async fn add_uri(&self, _id: &str, _payload: &SpawnPayload) -> Result<String, String> {
        let call = self.add_uri_calls.fetch_add(1, Ordering::SeqCst) + 1;
        if let Some(tx) = self.gid_tx.lock().await.take() {
            let _ = tx.send(());
            tokio::time::sleep(Duration::from_millis(50)).await;
            Ok("late-gid".to_string())
        } else {
            Ok(format!("gid-{call}"))
        }
    }

    async fn remove_uri(&self, gid: &str) -> Result<(), String> {
        assert_eq!(gid, "late-gid");
        self.remove_uri_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    async fn run_media(&self, _id: &str, _payload: &SpawnPayload, _generation: u64) -> Result<(), String> {
        unreachable!("media is not used by delayed aria2 tests")
    }
}

#[async_trait::async_trait]
impl SidecarSpawner for GatedAria2Spawner {
    async fn add_uri(&self, _id: &str, _payload: &SpawnPayload) -> Result<String, String> {
        let call = self.add_uri_calls.fetch_add(1, Ordering::SeqCst) + 1;
        if let Some(started) = self.add_uri_started.lock().await.take() {
            let _ = started.send(());
        }
        if let Some(release) = self.release_add_uri.lock().await.take() {
            release
                .await
                .map_err(|_| "test did not release the addUri gate".to_string())?;
        }
        Ok(format!("gated-gid-{call}"))
    }

    async fn remove_uri(&self, _gid: &str) -> Result<(), String> {
        Ok(())
    }

    async fn run_media(
        &self,
        _id: &str,
        _payload: &SpawnPayload,
        _generation: u64,
    ) -> Result<(), String> {
        unreachable!("media is not used by gated aria2 tests")
    }
}

#[async_trait::async_trait]
impl SidecarSpawner for FailFirstAria2Spawner {
    async fn add_uri(&self, _id: &str, _payload: &SpawnPayload) -> Result<String, String> {
        let call = self.add_uri_calls.fetch_add(1, Ordering::SeqCst) + 1;
        if self
            .fail_first
            .swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            Err("initial aria2 RPC failure".to_string())
        } else {
            Ok(format!("gid-{call}"))
        }
    }

    async fn remove_uri(&self, _gid: &str) -> Result<(), String> {
        Ok(())
    }

    async fn run_media(&self, _id: &str, _payload: &SpawnPayload, _generation: u64) -> Result<(), String> {
        unreachable!("media is not used by fail-first aria2 tests")
    }
}

impl CountingSpawner {
    fn new() -> Self {
        Self {
            add_uri_calls: AtomicUsize::new(0),
            media_calls: AtomicUsize::new(0),
            speed_limit_calls: AtomicUsize::new(0),
            last_speed_limit: std::sync::Mutex::new(None),
            torrent_upload_limit_calls: AtomicUsize::new(0),
            last_torrent_upload_limit: std::sync::Mutex::new(None),
            block_torrent_upload_limit: std::sync::atomic::AtomicBool::new(false),
            torrent_upload_limit_started: tokio::sync::Notify::new(),
            torrent_upload_limit_release: tokio::sync::Notify::new(),
            torrent_peer_options_calls: AtomicUsize::new(0),
            last_torrent_peer_options: std::sync::Mutex::new(None),
            block_torrent_peer_options: std::sync::atomic::AtomicBool::new(false),
            torrent_peer_options_started: tokio::sync::Notify::new(),
            torrent_peer_options_release: tokio::sync::Notify::new(),
            add_speed_limits: std::sync::Mutex::new(Vec::new()),
            add_peer_options: std::sync::Mutex::new(Vec::new()),
            add_transfer_context: std::sync::Mutex::new(Vec::new()),
            block_speed_limit: std::sync::atomic::AtomicBool::new(false),
            speed_limit_started: tokio::sync::Notify::new(),
            speed_limit_release: tokio::sync::Notify::new(),
        }
    }
}

#[async_trait::async_trait]
impl SidecarSpawner for RefreshOutcomeSpawner {
    async fn add_uri(&self, _id: &str, _payload: &SpawnPayload) -> Result<String, String> {
        unreachable!("refresh outcome tests do not spawn aria2")
    }

    async fn remove_uri(&self, _gid: &str) -> Result<(), String> {
        unreachable!("refresh outcome tests do not remove aria2")
    }

    async fn refresh_uri(&self, _gid: &str) -> Result<Aria2RefreshOutcome, String> {
        self.refresh_calls.fetch_add(1, Ordering::SeqCst);
        Ok(self.outcome)
    }

    async fn run_media(
        &self,
        _id: &str,
        _payload: &SpawnPayload,
        _generation: u64,
    ) -> Result<(), String> {
        unreachable!("refresh outcome tests do not run media")
    }
}

#[async_trait::async_trait]
impl SidecarSpawner for RecreateSpawner {
    async fn add_uri(&self, _id: &str, _payload: &SpawnPayload) -> Result<String, String> {
        Ok("gid-recreate-old".to_string())
    }

    async fn remove_uri(&self, gid: &str) -> Result<(), String> {
        assert_eq!(gid, "gid-recreate-new");
        self.remove_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    async fn recreate_uri(
        &self,
        _id: &str,
        _gid: &str,
        _payload: &SpawnPayload,
    ) -> Result<Aria2RecreateOutcome, String> {
        self.recreate_calls.fetch_add(1, Ordering::SeqCst);
        self.recreate_started.notify_one();
        if self.block_recreate.load(Ordering::SeqCst) {
            self.release_recreate.notified().await;
        }
        Ok(self.outcome.lock().unwrap().clone())
    }

    async fn run_media(
        &self,
        _id: &str,
        _payload: &SpawnPayload,
        _generation: u64,
    ) -> Result<(), String> {
        unreachable!("media is not used by recreation tests")
    }
}

#[async_trait::async_trait]
impl firelink_lib::queue::SidecarSpawner for CountingSpawner {
    async fn add_uri(&self, _id: &str, payload: &SpawnPayload) -> Result<String, String> {
        let call = self.add_uri_calls.fetch_add(1, Ordering::SeqCst) + 1;
        self.add_speed_limits
            .lock()
            .unwrap()
            .push(payload.speed_limit.clone());
        self.add_peer_options
            .lock()
            .unwrap()
            .push((
                payload.torrent_max_peers,
                payload.torrent_peer_speed_limit.clone(),
            ));
        self.add_transfer_context.lock().unwrap().push((
            payload.headers.clone(),
            payload.proxy.clone(),
            payload.connections,
        ));
        Ok(format!("gid-{call}"))
    }
    async fn remove_uri(&self, _gid: &str) -> Result<(), String> {
        Ok(())
    }
    async fn set_download_speed_limit(
        &self,
        _gid: &str,
        limit: Option<&str>,
    ) -> Result<(), String> {
        self.speed_limit_calls.fetch_add(1, Ordering::SeqCst);
        *self.last_speed_limit.lock().unwrap() = limit.map(str::to_string);
        if self
            .block_speed_limit
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            self.speed_limit_started.notify_one();
            self.speed_limit_release.notified().await;
        }
        Ok(())
    }
    async fn set_torrent_upload_limit(
        &self,
        _gid: &str,
        limit: Option<&str>,
    ) -> Result<(), String> {
        self.torrent_upload_limit_calls.fetch_add(1, Ordering::SeqCst);
        *self.last_torrent_upload_limit.lock().unwrap() = limit.map(str::to_string);
        if self
            .block_torrent_upload_limit
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            self.torrent_upload_limit_started.notify_one();
            self.torrent_upload_limit_release.notified().await;
        }
        Ok(())
    }
    async fn set_torrent_peer_options(
        &self,
        _gid: &str,
        max_peers: u32,
        peer_speed_limit: &str,
    ) -> Result<(), String> {
        self.torrent_peer_options_calls.fetch_add(1, Ordering::SeqCst);
        *self.last_torrent_peer_options.lock().unwrap() =
            Some((max_peers, peer_speed_limit.to_string()));
        if self
            .block_torrent_peer_options
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            self.torrent_peer_options_started.notify_one();
            self.torrent_peer_options_release.notified().await;
        }
        Ok(())
    }
    async fn run_media(&self, _id: &str, _payload: &SpawnPayload, _generation: u64) -> Result<(), String> {
        self.media_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

/// Build a QueueManager with a fake spawner. Tauri's mock AppHandle is needed
/// for emit; we construct the minimal mock.
fn make_manager(capacity: usize) -> (QueueManager<tauri::test::MockRuntime>, Arc<CountingSpawner>) {
    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let spawner = Arc::new(CountingSpawner::new());
    let mgr = QueueManager::test_new(app.handle().clone(), capacity, spawner.clone());
    (mgr, spawner)
}

fn sample_task(id: &str) -> QueuedTask {
    QueuedTask {
        id: id.to_string(),
        queue_id: "main".to_string(),
        kind: TaskKind::Aria2,
        lifecycle_generation: 0,
        payload: SpawnPayload::default(),
    }
}

#[tokio::test]
async fn push_appends_to_pending_and_emits_queued() {
    let (mgr, _spawner) = make_manager(2);
    mgr.push(sample_task("a")).await.unwrap();
    mgr.push(sample_task("b")).await.unwrap();
    let order = mgr.pending_order(None).await;
    assert_eq!(order, vec!["a".to_string(), "b".to_string()]);
}

#[tokio::test]
async fn cancelled_enqueue_generation_cannot_register_after_a_newer_user_action() {
    let (mgr, _spawner) = make_manager(2);
    mgr.cancel_enqueue_generation("a", 4).await;

    let stale = mgr.push_with_generation(sample_task("a"), 4).await;
    assert!(
        stale.is_err(),
        "cancelled generation must not enter the queue"
    );
    assert!(!mgr.is_registered("a").await);

    mgr.push_with_generation(sample_task("a"), 5)
        .await
        .expect("newer generation should be accepted");
    assert_eq!(mgr.pending_order(None).await, vec!["a".to_string()]);
}

#[tokio::test]
async fn cancellation_between_reservation_and_commit_cannot_start_the_task() {
    let (mgr, _spawner) = make_manager(2);
    let previous = mgr
        .reserve_enqueue_generation("a", 7)
        .await
        .expect("reservation should succeed");
    mgr.cancel_enqueue_generation("a", 7).await;

    let committed = mgr
        .commit_reserved_enqueue(sample_task("a"), 7, previous)
        .await;
    assert!(committed.is_err(), "cancelled reservation must not commit");
    mgr.rollback_enqueue_reservation("a", 7, previous).await;

    assert!(!mgr.is_registered("a").await);
    assert!(mgr.pending_order(None).await.is_empty());
    assert!(mgr.push_with_generation(sample_task("a"), 7).await.is_err());
    mgr.push_with_generation(sample_task("a"), 8)
        .await
        .expect("a newer generation should remain startable");
}

#[tokio::test]
async fn accepted_generation_cannot_be_replayed_after_registry_release() {
    let (mgr, _spawner) = make_manager(2);
    mgr.push_with_generation(sample_task("a"), 3)
        .await
        .expect("first enqueue should succeed");
    assert!(mgr.remove_from_pending("a").await);
    mgr.release_registered_id("a").await;

    assert!(mgr.push_with_generation(sample_task("a"), 3).await.is_err());
    mgr.push_with_generation(sample_task("a"), 4)
        .await
        .expect("only a newer lifecycle may reuse the id");
}

#[tokio::test]
async fn generation_fenced_pending_removal_handles_a_registry_gap() {
    let (mgr, _spawner) = make_manager(2);
    mgr.push_with_generation(sample_task("pending-gap"), 7)
        .await
        .expect("the pending lifecycle should be accepted");
    assert_eq!(
        mgr.registered_lifecycle_generation("pending-gap").await,
        Some(7)
    );

    // Model a delayed cleanup observing the pending task after its registry
    // marker has already been released. Only the exact lifecycle may be
    // removed; a newer generation must remain untouched.
    mgr.release_registered_id("pending-gap").await;
    assert!(!mgr
        .remove_from_pending_for_generation("pending-gap", 8)
        .await);
    assert_eq!(mgr.pending_order(None).await, vec!["pending-gap".to_string()]);
    assert!(mgr
        .remove_from_pending_for_generation("pending-gap", 7)
        .await);
    assert!(mgr.pending_order(None).await.is_empty());
}

#[tokio::test]
async fn release_permit_is_idempotent() {
    let (mgr, _spawner) = make_manager(2);
    let permit = mgr.acquire_permit().await;
    mgr.park_permit("a", permit.unwrap()).await;
    let avail_before = mgr.available_permits();
    mgr.release_permit("a").await; // first release: frees the slot
    let avail_after_first = mgr.available_permits();
    mgr.release_permit("a").await; // second release: no-op
    let avail_after_second = mgr.available_permits();
    assert_eq!(avail_after_first - avail_before, 1);
    assert_eq!(
        avail_after_second, avail_after_first,
        "second release must not free another slot"
    );
}

#[tokio::test]
async fn ensure_aria2_permit_does_not_double_acquire() {
    let (mgr, _spawner) = make_manager(2);
    assert!(mgr.ensure_aria2_permit("a").await);
    assert!(!mgr.ensure_aria2_permit("a").await);
    assert_eq!(mgr.available_permits(), 1);

    mgr.release_permit("a").await;
    assert_eq!(mgr.available_permits(), 2);
}

#[tokio::test]
async fn backend_power_activity_follows_active_permits_not_queue_reservations() {
    let (mgr, _spawner) = make_manager(2);
    assert_eq!(mgr.power_manager().active_transfer_count(), 0);

    let reservation = mgr
        .reserve_enqueue_generation("queued", 1)
        .await
        .expect("queue reservation should succeed");
    assert_eq!(mgr.power_manager().active_transfer_count(), 0);
    mgr.rollback_enqueue_reservation("queued", 1, reservation)
        .await;

    assert!(mgr.ensure_aria2_permit("active").await);
    assert_eq!(mgr.power_manager().active_transfer_count(), 1);
    mgr.release_permit("active").await;
    assert_eq!(mgr.power_manager().active_transfer_count(), 0);
}

#[tokio::test]
async fn live_aria2_speed_limit_updates_the_current_gid_and_payload() {
    let (manager, spawner) = make_manager(1);
    let manager = Arc::new(manager);
    let mut task = aria2_task("speed-limit");
    task.payload.speed_limit = Some("1M".to_string());
    manager.push(task).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), async {
        loop {
            if manager.aria2_gid_for_download("speed-limit").is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("aria2 dispatch should register a gid");

    manager
        .set_aria2_download_speed_limit("speed-limit", Some("512K".to_string()))
        .await
        .unwrap();
    assert_eq!(spawner.speed_limit_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        spawner.last_speed_limit.lock().unwrap().as_deref(),
        Some("512K")
    );
    assert!(manager.aria2_speed_limited("speed-limit").await);

    manager
        .set_aria2_download_speed_limit("speed-limit", None)
        .await
        .unwrap();
    assert_eq!(spawner.speed_limit_calls.load(Ordering::SeqCst), 2);
    assert!(spawner.last_speed_limit.lock().unwrap().is_none());
    assert!(!manager.aria2_speed_limited("speed-limit").await);

    manager
        .apply_completion(
            "speed-limit",
            firelink_lib::queue::PendingOutcome::Complete,
        )
        .await;
    dispatcher.abort();
}

#[tokio::test]
async fn explicit_zero_download_limit_overrides_the_global_limit_and_survives_admission() {
    let (manager, spawner) = make_manager(1);
    let manager = Arc::new(manager);
    manager.set_aria2_global_speed_limit(Some("2M".to_string()));
    let mut task = aria2_task("speed-unlimited-override");
    task.payload.speed_limit = Some("0".to_string());
    manager.push(task).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), async {
        loop {
            if manager
                .aria2_gid_for_download("speed-unlimited-override")
                .is_some()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("aria2 dispatch should register a gid");

    assert_eq!(
        spawner.add_speed_limits.lock().unwrap().as_slice(),
        &[Some("0".to_string())]
    );
    assert!(!manager
        .aria2_speed_limited("speed-unlimited-override")
        .await);

    manager
        .apply_completion(
            "speed-unlimited-override",
            firelink_lib::queue::PendingOutcome::Complete,
        )
        .await;
    dispatcher.abort();
}

#[tokio::test]
async fn system_action_fence_rejects_new_work_and_force_bypasses_only_firelink_safety() {
    let (manager, _spawner) = make_manager(1);
    let mut queued = aria2_task("queued-before-action");
    manager.push(queued.clone()).await.unwrap();
    assert!(manager.begin_system_action(false).await.is_err());
    assert!(manager.remove_from_pending("queued-before-action").await);

    assert!(manager.ensure_aria2_permit("active-before-action").await);
    assert!(manager.begin_system_action(false).await.is_err());
    manager.release_permit("active-before-action").await;

    manager
        .begin_torrent_move("moving-before-action")
        .await
        .unwrap();
    assert!(manager.begin_system_action(false).await.is_err());
    manager.finish_torrent_move("moving-before-action");

    manager.begin_system_action(true).await.unwrap();
    let candidate = manager.acquire_aria2_permit_candidate().await.unwrap();
    assert!(!manager
        .park_aria2_permit_if_missing("candidate-during-action", candidate)
        .await);
    assert!(!manager.has_active_permit("candidate-during-action").await);
    queued.id = "queued-during-action".to_string();
    assert!(manager.push(queued).await.is_err());
    manager.end_system_action();
    manager.push(aria2_task("queued-after-action")).await.unwrap();
}

#[tokio::test]
async fn live_aria2_speed_limit_rejects_invalid_and_non_active_requests() {
    let (manager, spawner) = make_manager(1);
    assert!(manager
        .set_aria2_download_speed_limit("missing", Some("not-a-rate".to_string()))
        .await
        .is_err());
    assert!(manager
        .set_aria2_download_speed_limit("missing", Some("512K".to_string()))
        .await
        .is_err());
    assert_eq!(spawner.speed_limit_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn live_aria2_speed_limit_does_not_update_payload_after_gid_replacement() {
    let (manager, spawner) = make_manager(1);
    let manager = Arc::new(manager);
    let mut task = aria2_task("speed-stale");
    task.payload.speed_limit = Some("1M".to_string());
    manager.push(task).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), async {
        loop {
            if manager.aria2_gid_for_download("speed-stale").is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("aria2 dispatch should register a gid");

    spawner
        .block_speed_limit
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let started = spawner.speed_limit_started.notified();
    let setter = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move {
            manager
                .set_aria2_download_speed_limit("speed-stale", Some("512K".to_string()))
                .await
        })
    };
    timeout(Duration::from_secs(1), started)
        .await
        .expect("speed RPC should start");

    manager
        .remember_gid("speed-stale".to_string(), "gid-replaced".to_string())
        .await;
    spawner.speed_limit_release.notify_one();
    assert!(setter.await.unwrap().is_err());
    assert!(manager.aria2_speed_limited("speed-stale").await);

    manager
        .apply_completion(
            "speed-stale",
            firelink_lib::queue::PendingOutcome::Complete,
        )
        .await;
    dispatcher.abort();
}

#[tokio::test]
async fn live_torrent_upload_limit_updates_current_gid_and_payload() {
    let (manager, spawner) = make_manager(1);
    let manager = Arc::new(manager);
    let mut task = aria2_task("torrent-upload-limit");
    task.payload.is_torrent = true;
    manager.push(task).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), async {
        loop {
            if manager.aria2_gid_for_download("torrent-upload-limit").is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("aria2 dispatch should register a Torrent gid");

    manager
        .set_aria2_torrent_upload_limit(
            "torrent-upload-limit",
            Some("512K".to_string()),
        )
        .await
        .unwrap();
    assert_eq!(
        spawner.torrent_upload_limit_calls.load(Ordering::SeqCst),
        1
    );
    assert_eq!(
        spawner
            .last_torrent_upload_limit
            .lock()
            .unwrap()
            .as_deref(),
        Some("512K")
    );
    manager
        .set_aria2_torrent_upload_limit("torrent-upload-limit", None)
        .await
        .unwrap();
    assert_eq!(
        spawner.torrent_upload_limit_calls.load(Ordering::SeqCst),
        2
    );
    assert!(spawner
        .last_torrent_upload_limit
        .lock()
        .unwrap()
        .is_none());

    manager.clear_aria2_retry_state("torrent-upload-limit").await;
    manager.forget_aria2_gid("torrent-upload-limit").await;
    manager.release_permit("torrent-upload-limit").await;
    manager.release_registered_id("torrent-upload-limit").await;
    dispatcher.abort();
}

#[tokio::test]
async fn live_torrent_upload_limit_rejects_non_torrents_and_invalid_values() {
    let (manager, spawner) = make_manager(1);

    assert!(manager
        .set_aria2_torrent_upload_limit("missing", Some("512K".to_string()))
        .await
        .is_err());

    let manager = Arc::new(manager);
    let task = aria2_task("ordinary-download");
    manager.push(task).await.unwrap();
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), async {
        loop {
            if manager.aria2_gid_for_download("ordinary-download").is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("aria2 dispatch should register a gid");

    assert!(manager
        .set_aria2_torrent_upload_limit("ordinary-download", Some("not-a-rate".to_string()))
        .await
        .is_err());
    assert!(manager
        .set_aria2_torrent_upload_limit("ordinary-download", Some("512K".to_string()))
        .await
        .is_err());
    assert_eq!(spawner.torrent_upload_limit_calls.load(Ordering::SeqCst), 0);

    manager
        .apply_completion(
            "ordinary-download",
            firelink_lib::queue::PendingOutcome::Complete,
        )
        .await;
    dispatcher.abort();
}

#[tokio::test]
async fn live_torrent_upload_limit_does_not_update_after_gid_replacement() {
    let (manager, spawner) = make_manager(1);
    let manager = Arc::new(manager);
    let mut task = aria2_task("torrent-upload-stale");
    task.payload.is_torrent = true;
    manager.push(task).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), async {
        loop {
            if manager.aria2_gid_for_download("torrent-upload-stale").is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("aria2 dispatch should register a Torrent gid");

    spawner
        .block_torrent_upload_limit
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let started = spawner.torrent_upload_limit_started.notified();
    let setter = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move {
            manager
                .set_aria2_torrent_upload_limit(
                    "torrent-upload-stale",
                    Some("512K".to_string()),
                )
                .await
        })
    };
    timeout(Duration::from_secs(1), started)
        .await
        .expect("Torrent upload RPC should start");

    manager
        .remember_gid(
            "torrent-upload-stale".to_string(),
            "gid-replaced".to_string(),
        )
        .await;
    spawner.torrent_upload_limit_release.notify_one();
    assert!(setter.await.unwrap().is_err());

    manager.clear_aria2_retry_state("torrent-upload-stale").await;
    manager.forget_aria2_gid("torrent-upload-stale").await;
    manager.release_permit("torrent-upload-stale").await;
    manager.release_registered_id("torrent-upload-stale").await;
    dispatcher.abort();
}

#[tokio::test]
async fn live_torrent_peer_options_update_current_gid_and_payload() {
    let (manager, spawner) = make_manager(1);
    let manager = Arc::new(manager);
    let mut task = aria2_task("torrent-peer-options");
    task.payload.is_torrent = true;
    manager.push(task).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), async {
        loop {
            if manager.aria2_gid_for_download("torrent-peer-options").is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("aria2 dispatch should register a Torrent gid");

    manager
        .set_aria2_torrent_peer_options(
            "torrent-peer-options",
            Some(120),
            Some("2M".to_string()),
        )
        .await
        .unwrap();
    assert_eq!(spawner.torrent_peer_options_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        spawner.last_torrent_peer_options.lock().unwrap().as_ref(),
        Some(&(120, "2M".to_string()))
    );
    manager
        .set_aria2_torrent_peer_options("torrent-peer-options", None, None)
        .await
        .unwrap();
    assert_eq!(spawner.torrent_peer_options_calls.load(Ordering::SeqCst), 2);
    assert_eq!(
        spawner.last_torrent_peer_options.lock().unwrap().as_ref(),
        Some(&(128, "10M".to_string()))
    );
    manager.clear_aria2_retry_state("torrent-peer-options").await;
    manager.forget_aria2_gid("torrent-peer-options").await;
    manager.release_permit("torrent-peer-options").await;
    manager.release_registered_id("torrent-peer-options").await;
    dispatcher.abort();
}

#[tokio::test]
async fn live_torrent_peer_options_reject_invalid_values_and_stale_gid() {
    let (manager, spawner) = make_manager(1);
    let manager = Arc::new(manager);
    let mut task = aria2_task("torrent-peer-options-stale");
    task.payload.is_torrent = true;
    manager.push(task).await.unwrap();
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), async {
        loop {
            if manager
                .aria2_gid_for_download("torrent-peer-options-stale")
                .is_some()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("aria2 dispatch should register a Torrent gid");

    assert!(manager
        .set_aria2_torrent_peer_options(
            "torrent-peer-options-stale",
            Some(1001),
            Some("2M".to_string()),
        )
        .await
        .is_err());
    assert!(manager
        .set_aria2_torrent_peer_options(
            "torrent-peer-options-stale",
            Some(100),
            Some("not-a-rate".to_string()),
        )
        .await
        .is_err());
    assert_eq!(spawner.torrent_peer_options_calls.load(Ordering::SeqCst), 0);

    spawner
        .block_torrent_peer_options
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let started = spawner.torrent_peer_options_started.notified();
    let setter = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move {
            manager
                .set_aria2_torrent_peer_options(
                    "torrent-peer-options-stale",
                    Some(100),
                    Some("2M".to_string()),
                )
                .await
        })
    };
    timeout(Duration::from_secs(1), started)
        .await
        .expect("Torrent peer options RPC should start");

    manager
        .remember_gid(
            "torrent-peer-options-stale".to_string(),
            "gid-replaced".to_string(),
        )
        .await;
    spawner.torrent_peer_options_release.notify_one();
    assert!(setter.await.unwrap().is_err());

    manager.clear_aria2_retry_state("torrent-peer-options-stale").await;
    manager.forget_aria2_gid("torrent-peer-options-stale").await;
    manager.release_permit("torrent-peer-options-stale").await;
    manager.release_registered_id("torrent-peer-options-stale").await;
    dispatcher.abort();
}

#[tokio::test]
async fn retry_readds_aria2_with_the_latest_live_speed_limit() {
    use firelink_lib::queue::PendingOutcome;

    let (mgr, spawner) = make_manager(1);
    let manager = Arc::new(mgr);
    let mut task = aria2_task("speed-retry");
    task.payload.max_tries = Some(1);
    task.payload.speed_limit = Some("1M".to_string());
    manager.push(task).await.unwrap();
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };

    timeout(Duration::from_secs(1), async {
        loop {
            if spawner.add_uri_calls.load(Ordering::SeqCst) >= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("initial aria2 add should run");
    manager
        .handle_aria2_event(
            "gid-1",
            PendingOutcome::Error(
                "aria2 error code 1: Failed to receive data, cause: protocol error".to_string(),
            ),
        )
        .await;
    manager
        .set_aria2_download_speed_limit("speed-retry", Some("512K".to_string()))
        .await
        .unwrap();

    timeout(Duration::from_secs(4), async {
        loop {
            if spawner.add_uri_calls.load(Ordering::SeqCst) >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("retry should re-add after backoff");
    assert_eq!(
        spawner.add_speed_limits.lock().unwrap().as_slice(),
        &[Some("1M".to_string()), Some("512K".to_string())]
    );

    manager
        .handle_aria2_event(
            "gid-2",
            PendingOutcome::Error("permanent failure".to_string()),
        )
        .await;
    dispatcher.abort();
}

#[tokio::test]
async fn retry_readds_torrent_with_the_latest_live_peer_options() {
    use firelink_lib::queue::PendingOutcome;

    let (mgr, spawner) = make_manager(1);
    let manager = Arc::new(mgr);
    let mut task = aria2_task("peer-options-retry");
    task.payload.is_torrent = true;
    task.payload.max_tries = Some(1);
    task.payload.torrent_max_peers = Some(120);
    task.payload.torrent_peer_speed_limit = Some("1M".to_string());
    manager.push(task).await.unwrap();
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };

    timeout(Duration::from_secs(1), async {
        loop {
            if spawner.add_uri_calls.load(Ordering::SeqCst) >= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("initial Torrent add should run");

    manager
        .handle_aria2_event(
            "gid-1",
            PendingOutcome::Error(
                "aria2 error code 1: Failed to receive data, cause: protocol error".to_string(),
            ),
        )
        .await;
    manager
        .set_aria2_torrent_peer_options(
            "peer-options-retry",
            Some(240),
            Some("2M".to_string()),
        )
        .await
        .unwrap();

    timeout(Duration::from_secs(4), async {
        loop {
            if spawner.add_uri_calls.load(Ordering::SeqCst) >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("Torrent retry should re-add after backoff");
    assert_eq!(
        spawner.add_peer_options.lock().unwrap().as_slice(),
        &[
            (Some(120), Some("1M".to_string())),
            (Some(240), Some("2M".to_string()))
        ]
    );

    manager
        .clear_aria2_retry_state("peer-options-retry")
        .await;
    manager
        .forget_aria2_gid("peer-options-retry")
        .await;
    manager.release_permit("peer-options-retry").await;
    manager.release_registered_id("peer-options-retry").await;
    dispatcher.abort();
}

#[tokio::test]
async fn stale_aria2_permit_candidate_cannot_replace_current_permit() {
    let (mgr, _spawner) = make_manager(2);
    let existing = mgr.acquire_permit().await.unwrap();
    assert!(mgr
        .park_aria2_permit_if_missing("a", existing)
        .await);

    let candidate = mgr.acquire_aria2_permit_candidate().await.unwrap();
    assert!(!mgr
        .park_aria2_permit_if_missing("a", candidate)
        .await);
    assert_eq!(mgr.available_permits(), 1);

    mgr.release_permit("a").await;
    assert_eq!(mgr.available_permits(), 2);
}

#[tokio::test]
async fn aria2_control_epoch_invalidates_stale_resume_workers() {
    let (mgr, _spawner) = make_manager(1);
    let first_resume = mgr.next_aria2_control_epoch("a").await;
    assert!(mgr.is_aria2_control_epoch_current("a", first_resume).await);

    let pause = mgr.next_aria2_control_epoch("a").await;
    assert_ne!(pause, first_resume);
    assert!(!mgr.is_aria2_control_epoch_current("a", first_resume).await);
    assert!(mgr.is_aria2_control_epoch_current("a", pause).await);
}

#[tokio::test]
async fn stale_terminal_event_cannot_complete_a_newer_control_epoch() {
    use firelink_lib::queue::PendingOutcome;

    let (mgr, _spawner) = make_manager(1);
    let manager = Arc::new(mgr);
    manager.push(aria2_task("stale-event")).await.unwrap();
    let permit = manager.acquire_permit().await.expect("permit");
    manager.park_permit("stale-event", permit).await;

    let old_epoch = manager.next_aria2_control_epoch("stale-event").await;
    manager
        .remember_gid("stale-event".to_string(), "gid-old".to_string())
        .await;
    manager.next_aria2_control_epoch("stale-event").await;

    manager
        .handle_aria2_event("gid-old", PendingOutcome::Complete)
        .await;

    assert!(
        !manager
            .is_aria2_control_epoch_current("stale-event", old_epoch)
            .await
    );
    assert_eq!(
        manager.available_permits(),
        0,
        "a terminal event from an older epoch must not release the newer lifecycle permit"
    );
    manager.forget_aria2_gid("stale-event").await;
    manager.release_permit("stale-event").await;
    manager.release_registered_id("stale-event").await;
}

#[tokio::test]
async fn resumed_gid_rebinds_to_the_new_control_epoch() {
    use firelink_lib::queue::PendingOutcome;

    let (mgr, _spawner) = make_manager(1);
    let manager = Arc::new(mgr);
    manager.push(aria2_task("resumed-gid")).await.unwrap();
    let permit = manager.acquire_permit().await.expect("permit");
    manager.park_permit("resumed-gid", permit).await;
    manager
        .remember_gid("resumed-gid".to_string(), "gid-resumed".to_string())
        .await;

    let resume_epoch = manager.next_aria2_control_epoch("resumed-gid").await;
    let resume_owner_revision = manager.current_aria2_owner_revision("resumed-gid").await;
    manager
        .handle_aria2_event("gid-resumed", PendingOutcome::Complete)
        .await;
    assert_eq!(
        manager.available_permits(),
        0,
        "the old GID epoch must not complete the resumed lifecycle"
    );

    assert!(manager
        .rebind_aria2_gid_epoch(
            "resumed-gid",
            "gid-resumed",
            resume_epoch,
            resume_owner_revision,
        )
        .await);
    manager
        .handle_aria2_event("gid-resumed", PendingOutcome::Complete)
        .await;

    assert_eq!(manager.available_permits(), 1);
    assert!(manager.aria2_gid_for_download("resumed-gid").is_none());
}

#[tokio::test]
async fn gid_mapping_snapshot_is_invalid_after_epoch_or_gid_replacement() {
    let (mgr, _spawner) = make_manager(1);

    mgr.remember_gid("snapshot".to_string(), "gid-old".to_string())
        .await;
    let old_mapping = mgr
        .aria2_gid_mapping("gid-old")
        .expect("the first gid should be mapped");
    assert!(mgr.is_current_aria2_gid_mapping("gid-old", &old_mapping));

    let resume_epoch = mgr.next_aria2_control_epoch("snapshot").await;
    let resume_owner_revision = mgr.current_aria2_owner_revision("snapshot").await;
    assert!(mgr
        .rebind_aria2_gid_epoch("snapshot", "gid-old", resume_epoch, resume_owner_revision)
        .await);
    assert!(!mgr.is_current_aria2_gid_mapping("gid-old", &old_mapping));

    mgr.remember_gid("snapshot".to_string(), "gid-new".to_string())
        .await;
    assert!(mgr.aria2_gid_mapping("gid-old").is_none());
    let new_mapping = mgr
        .aria2_gid_mapping("gid-new")
        .expect("the replacement gid should be mapped");
    assert!(mgr.is_current_aria2_gid_mapping("gid-new", &new_mapping));
}

#[tokio::test]
async fn forgetting_aria2_gid_clears_mapping_without_releasing_twice() {
    let (mgr, _spawner) = make_manager(1);
    let permit = mgr.acquire_permit().await;
    mgr.park_permit("a", permit.unwrap()).await;
    mgr.remember_gid("a".to_string(), "gid-a".to_string()).await;

    assert_eq!(mgr.forget_aria2_gid("a").await.as_deref(), Some("gid-a"));
    assert!(mgr.aria2_gid_for_download("a").is_none());
    assert_eq!(mgr.available_permits(), 0);

    mgr.release_permit("a").await;
    mgr.release_permit("a").await;
    assert_eq!(mgr.available_permits(), 1);
}

#[tokio::test]
async fn push_then_pop_front_drains_fifo() {
    let (mgr, _spawner) = make_manager(2);
    mgr.push(sample_task("a")).await.unwrap();
    mgr.push(sample_task("b")).await.unwrap();
    let first = mgr.pop_front().await.expect("some task");
    let second = mgr.pop_front().await.expect("some task");
    assert_eq!(first.id, "a");
    assert_eq!(second.id, "b");
    assert!(mgr.pop_front().await.is_none());
}

#[tokio::test]
async fn dispatcher_parks_when_idle_no_busy_spin() {
    let (mgr, _spawner) = make_manager(3);
    let mgr_arc = Arc::new(mgr);
    let handle = {
        let mgr_clone = Arc::clone(&mgr_arc);
        tokio::spawn(async move { mgr_clone.run_dispatcher().await })
    };

    // Queue is empty. Sleep long enough for any busy-spin to drain permits.
    tokio::time::sleep(Duration::from_millis(200)).await;

    // No permit should have been acquired while idle.
    assert_eq!(
        mgr_arc.available_permits(),
        3,
        "dispatcher must not acquire permits when pending is empty"
    );

    handle.abort();
}

#[tokio::test]
async fn cas_retirement_never_underflows() {
    let (mgr, _spawner) = make_manager(3);
    let mgr_arc = Arc::new(mgr);
    let handle = {
        let mgr_clone = Arc::clone(&mgr_arc);
        tokio::spawn(async move { mgr_clone.run_dispatcher().await })
    };

    // Repeatedly toggle capacity down while idle. A fetch_sub-based impl
    // would underflow to usize::MAX on the second set_capacity(1).
    for _ in 0..5 {
        mgr_arc.set_capacity(3);
        mgr_arc.set_capacity(1);
        mgr_arc.set_capacity(3);
    }
    tokio::time::sleep(Duration::from_millis(50)).await;

    let debt = mgr_arc.slots_to_retire_load();
    assert!(
        debt <= 2,
        "retirement debt must stay within [0, capacity-target], got {debt}"
    );

    handle.abort();
}

#[tokio::test]
async fn grow_releases_immediately_and_dispatches_waiting_tasks() {
    let (mgr, spawner) = make_manager(2);
    let mgr_arc = Arc::new(mgr);

    for i in 0..4 {
        mgr_arc.push(sample_task(&format!("t{i}"))).await.unwrap();
    }
    let handle = {
        let mgr_clone = Arc::clone(&mgr_arc);
        tokio::spawn(async move { mgr_clone.run_dispatcher().await })
    };

    // Give dispatcher time to dispatch 2 (capacity) of the 4.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let aria2_after_initial = spawner.add_uri_calls.load(Ordering::SeqCst);
    assert_eq!(
        aria2_after_initial, 2,
        "only capacity-many tasks dispatch initially"
    );

    // Grow to 4; the remaining 2 should dispatch.
    mgr_arc.set_capacity(4);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let aria2_after_grow = spawner.add_uri_calls.load(Ordering::SeqCst);
    assert_eq!(
        aria2_after_grow, 4,
        "grow must allow the waiting tasks to dispatch"
    );

    handle.abort();
}

#[tokio::test]
async fn shrink_converges_to_target_without_killing_active() {
    let (mgr, spawner) = make_manager(4);
    let mgr_arc = Arc::new(mgr);

    for i in 0..6 {
        mgr_arc.push(sample_task(&format!("t{i}"))).await.unwrap();
    }
    let handle = {
        let mgr_clone = Arc::clone(&mgr_arc);
        tokio::spawn(async move { mgr_clone.run_dispatcher().await })
    };

    // Let 4 dispatch (capacity).
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 4);

    // Shrink to 2 while 4 are "active" (permits parked).
    mgr_arc.set_capacity(2);

    // Release active permits. Debt is 2; two releases retire both, but the
    // remaining active count still equals the shrunken target.
    mgr_arc.release_permit("t0").await;
    mgr_arc.release_permit("t1").await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    assert_eq!(
        spawner.add_uri_calls.load(Ordering::SeqCst),
        4,
        "pending tasks must not dispatch while active count already meets the shrunken target"
    );

    mgr_arc.release_permit("t2").await;
    mgr_arc.release_permit("t3").await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    assert_eq!(
        spawner.add_uri_calls.load(Ordering::SeqCst),
        6,
        "pending tasks dispatch after active count falls below the shrunken target"
    );

    handle.abort();
}

#[tokio::test]
async fn aria2_resume_waits_for_shrunk_capacity() {
    let (mgr, _spawner) = make_manager(3);
    let mgr_arc = Arc::new(mgr);

    let active = mgr_arc.acquire_permit().await.unwrap();
    mgr_arc.park_permit("active", active).await;
    let paused = mgr_arc.acquire_permit().await.unwrap();
    mgr_arc.park_permit("paused", paused).await;
    mgr_arc.release_permit("paused").await;

    mgr_arc.set_capacity(1);

    let waiter = {
        let mgr_clone = Arc::clone(&mgr_arc);
        tokio::spawn(async move { mgr_clone.ensure_aria2_permit("paused").await })
    };

    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        !waiter.is_finished(),
        "paused resume must wait while current active count already meets shrunk limit"
    );

    mgr_arc.release_permit("active").await;
    assert!(timeout(Duration::from_secs(1), waiter)
        .await
        .expect("resume permit should unblock after active transfer exits")
        .expect("resume task should not panic"));
}

#[tokio::test]
async fn cancelled_resume_waiter_exits_without_capacity_release() {
    let (mgr, _spawner) = make_manager(1);
    let manager = Arc::new(mgr);
    manager
        .reserve_enqueue_generation("cancelled-resume", 1)
        .await
        .unwrap();
    let blocker = manager.acquire_permit().await.unwrap();
    manager.park_permit("blocker", blocker).await;

    let waiter = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move {
            manager
                .acquire_aria2_permit_candidate_for_queue("cancelled-resume", "main", 1, 0)
                .await
                .is_none()
        })
    };
    tokio::task::yield_now().await;
    assert!(
        !waiter.is_finished(),
        "resume worker should be waiting for capacity"
    );

    manager.cancel_aria2_retries("cancelled-resume").await;
    assert!(timeout(Duration::from_secs(1), waiter)
        .await
        .expect("cancellation should wake the waiting resume worker")
        .expect("resume worker should not panic"));
    manager.release_permit("blocker").await;
}

#[tokio::test]
async fn stale_control_epoch_wakes_a_waiting_resume_worker() {
    let (mgr, _spawner) = make_manager(1);
    let manager = Arc::new(mgr);
    manager
        .reserve_enqueue_generation("stale-resume", 1)
        .await
        .unwrap();
    let control_epoch = manager.next_aria2_control_epoch("stale-resume").await;
    let blocker = manager.acquire_permit().await.unwrap();
    manager.park_permit("blocker", blocker).await;

    let waiter = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move {
            manager
                .acquire_aria2_permit_candidate_for_queue("stale-resume", "main", 1, control_epoch)
                .await
                .is_none()
        })
    };
    tokio::task::yield_now().await;
    assert!(
        !waiter.is_finished(),
        "resume worker should be waiting for capacity"
    );

    manager.next_aria2_control_epoch("stale-resume").await;
    assert!(timeout(Duration::from_secs(1), waiter)
        .await
        .expect("a newer control epoch should wake the stale worker")
        .expect("resume worker should not panic"));
    manager.release_permit("blocker").await;
}

#[tokio::test]
async fn dispatcher_skips_a_full_front_queue_for_later_eligible_work() {
    let (manager, _spawner) = make_manager(2);
    let manager = Arc::new(manager);
    manager
        .replace_queue_limits(vec![
            ("queue-a".to_string(), Some(1)),
            ("queue-b".to_string(), Some(1)),
        ])
        .await
        .unwrap();

    manager.push(aria2_task_in_queue("a1", "queue-a")).await.unwrap();
    manager.push(aria2_task_in_queue("a2", "queue-a")).await.unwrap();
    manager.push(aria2_task_in_queue("b1", "queue-b")).await.unwrap();
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };

    timeout(Duration::from_secs(1), async {
        while manager.aria2_gid_for_download("a1").is_none()
            || manager.aria2_gid_for_download("b1").is_none()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("both eligible queues should finish dispatching");
    assert!(manager.aria2_gid_for_download("a1").is_some());
    assert!(manager.aria2_gid_for_download("b1").is_some());
    assert!(manager.aria2_gid_for_download("a2").is_none());

    dispatcher.abort();
}

#[tokio::test]
async fn dispatcher_admits_next_task_while_first_add_uri_is_blocked() {
    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let spawner = Arc::new(BlockingAria2Spawner::new());
    let manager = Arc::new(QueueManager::test_new(
        app.handle().clone(),
        2,
        spawner.clone(),
    ));
    manager.push(aria2_task("blocked-first")).await.unwrap();
    manager.push(aria2_task("admitted-second")).await.unwrap();

    let first_started = spawner.first_started.notified();
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), first_started)
        .await
        .expect("the first addUri should start");

    timeout(Duration::from_secs(1), spawner.second_started.notified())
        .await
        .expect("a blocked addUri must not serialize admission of the next task");

    spawner.release_first.notify_one();
    timeout(Duration::from_secs(1), async {
        while manager.aria2_gid_for_download("blocked-first").is_none()
            || manager.aria2_gid_for_download("admitted-second").is_none()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("both admitted tasks should finish dispatching");

    dispatcher.abort();
}

#[tokio::test]
async fn dispatcher_rotates_eligible_queues_without_starving_later_work() {
    let (manager, spawner) = make_manager(1);
    let manager = Arc::new(manager);
    manager
        .replace_queue_limits(vec![
            ("queue-a".to_string(), Some(1)),
            ("queue-b".to_string(), Some(1)),
        ])
        .await
        .unwrap();
    manager.push(aria2_task_in_queue("a1", "queue-a")).await.unwrap();
    manager.push(aria2_task_in_queue("a2", "queue-a")).await.unwrap();
    manager.push(aria2_task_in_queue("b1", "queue-b")).await.unwrap();
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };

    timeout(Duration::from_secs(1), async {
        while spawner.add_uri_calls.load(Ordering::SeqCst) < 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("first queue task should dispatch");
    manager.release_permit("a1").await;

    timeout(Duration::from_secs(1), async {
        while manager.aria2_gid_for_download("b1").is_none() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("later queue should be selected before another task from queue-a");
    assert!(manager.aria2_gid_for_download("a2").is_none());

    dispatcher.abort();
}

#[tokio::test]
async fn selected_start_hold_keeps_other_queues_eligible_and_preserves_priority() {
    let (manager, _spawner) = make_manager(1);
    let manager = Arc::new(manager);
    let hold = manager
        .begin_queue_dispatch_hold("selected")
        .await
        .expect("selected queue hold should start");
    manager
        .push(aria2_task_in_queue("older", "selected"))
        .await
        .unwrap();
    manager
        .push(aria2_task_in_queue("other-queue", "other"))
        .await
        .unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), async {
        while manager.aria2_gid_for_download("other-queue").is_none() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("a held queue must not block eligible work in another queue");
    assert!(manager.aria2_gid_for_download("older").is_none());

    // A becomes a newly selected start while older is still ahead in this
    // queue. Keep the queue held through its atomic order update.
    manager.release_permit("other-queue").await;
    manager
        .push(aria2_task_in_queue("selected", "selected"))
        .await
        .unwrap();
    assert_eq!(
        manager
            .move_many_in_queue_to(&["selected".to_string()], "selected", 0)
            .await,
        vec!["selected", "older"]
    );
    assert!(manager
        .end_queue_dispatch_hold("selected", &hold)
        .await);

    timeout(Duration::from_secs(1), async {
        while manager.aria2_gid_for_download("selected").is_none() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the selected row should take the next available slot");
    assert!(manager.aria2_gid_for_download("older").is_none());

    manager.release_permit("selected").await;
    timeout(Duration::from_secs(1), async {
        while manager.aria2_gid_for_download("older").is_none() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("older work should dispatch after the selected row");
    dispatcher.abort();
}

#[tokio::test]
async fn queue_limit_increase_wakes_waiting_work_and_decrease_keeps_active_tasks() {
    let (manager, spawner) = make_manager(3);
    let manager = Arc::new(manager);
    manager
        .replace_queue_limits(vec![("queue-a".to_string(), Some(2))])
        .await
        .unwrap();
    for id in ["a1", "a2", "a3"] {
        manager.push(aria2_task_in_queue(id, "queue-a")).await.unwrap();
    }
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };

    timeout(Duration::from_secs(1), async {
        while spawner.add_uri_calls.load(Ordering::SeqCst) < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("queue override should allow two active transfers");
    manager
        .replace_queue_limits(vec![("queue-a".to_string(), Some(1))])
        .await
        .unwrap();
    assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 2);

    manager.release_permit("a1").await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        spawner.add_uri_calls.load(Ordering::SeqCst),
        2,
        "reducing a queue limit must not admit work while one active transfer remains"
    );

    manager.release_permit("a2").await;
    timeout(Duration::from_secs(1), async {
        while spawner.add_uri_calls.load(Ordering::SeqCst) < 3 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("queue work should resume after active count falls below the reduced limit");

    dispatcher.abort();
}

#[tokio::test]
async fn queue_overrides_never_exceed_the_global_ceiling() {
    let (manager, spawner) = make_manager(2);
    let manager = Arc::new(manager);
    manager
        .replace_queue_limits(vec![
            ("queue-a".to_string(), Some(12)),
            ("queue-b".to_string(), Some(12)),
        ])
        .await
        .unwrap();
    for (id, queue_id) in [
        ("a1", "queue-a"),
        ("a2", "queue-a"),
        ("b1", "queue-b"),
        ("b2", "queue-b"),
    ] {
        manager.push(aria2_task_in_queue(id, queue_id)).await.unwrap();
    }
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };

    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 2);
    assert_eq!(manager.available_permits(), 0);

    dispatcher.abort();
}

#[tokio::test]
async fn queue_limit_configuration_rejects_malformed_input() {
    let (manager, _spawner) = make_manager(2);
    assert!(manager
        .replace_queue_limits(vec![(String::new(), Some(1))])
        .await
        .is_err());
    assert!(manager
        .replace_queue_limits(vec![("queue-a".to_string(), Some(0))])
        .await
        .is_err());
    assert!(manager
        .replace_queue_limits(vec![
            ("queue-a".to_string(), Some(1)),
            ("queue-a".to_string(), None),
        ])
        .await
        .is_err());
    manager
        .replace_queue_limits(vec![("queue-a".to_string(), None)])
        .await
        .unwrap();
}

#[tokio::test]
async fn stale_queue_resume_reservation_is_removed_when_activation_fails() {
    let (manager, _spawner) = make_manager(1);
    let previous = manager
        .reserve_enqueue_generation("candidate", 1)
        .await
        .unwrap();
    assert!(previous.is_none());
    let candidate = manager
        .acquire_aria2_permit_candidate_for_queue("candidate", "queue-a", 1, 0)
        .await
        .expect("candidate should reserve the queue slot");

    manager.release_registered_id("candidate").await;
    assert!(!manager
        .park_aria2_permit_if_missing_for_queue("candidate", "queue-a", 1, candidate)
        .await);
    assert_eq!(manager.available_permits(), 1);

    assert!(manager.ensure_aria2_permit_for_queue("replacement", "queue-a").await);
    manager.release_permit("replacement").await;
}

#[tokio::test]
async fn duplicate_pending_id_cannot_replace_an_existing_queue_ownership() {
    let (manager, spawner) = make_manager(2);
    let manager = Arc::new(manager);
    manager
        .replace_queue_limits(vec![
            ("queue-a".to_string(), Some(1)),
            ("queue-b".to_string(), Some(1)),
        ])
        .await
        .unwrap();
    assert!(manager
        .ensure_aria2_permit_for_queue("duplicate", "queue-b")
        .await);
    let previous = manager
        .reserve_enqueue_generation("duplicate", 1)
        .await
        .unwrap();
    manager
        .commit_reserved_enqueue(
            aria2_task_in_queue("duplicate", "queue-a"),
            1,
            previous,
        )
        .await
        .unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;

    assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 0);
    assert_eq!(manager.available_permits(), 1);
    manager.release_permit("duplicate").await;
    dispatcher.abort();
}

fn aria2_task(id: &str) -> QueuedTask {
    QueuedTask {
        id: id.to_string(),
        queue_id: "main".to_string(),
        kind: TaskKind::Aria2,
        lifecycle_generation: 0,
        payload: SpawnPayload::default(),
    }
}

fn aria2_task_in_queue(id: &str, queue_id: &str) -> QueuedTask {
    let mut task = aria2_task(id);
    task.queue_id = queue_id.to_string();
    task
}

fn media_task(id: &str) -> QueuedTask {
    QueuedTask {
        id: id.to_string(),
        queue_id: "main".to_string(),
        kind: TaskKind::Media,
        lifecycle_generation: 0,
        payload: SpawnPayload::default(),
    }
}

struct FixedMediaSpawner {
    outcome: Result<(), String>,
}

#[async_trait::async_trait]
impl SidecarSpawner for FixedMediaSpawner {
    async fn add_uri(&self, _id: &str, _payload: &SpawnPayload) -> Result<String, String> {
        unreachable!("aria2 is not used by media terminal-state tests")
    }

    async fn remove_uri(&self, _gid: &str) -> Result<(), String> {
        unreachable!("aria2 is not used by media terminal-state tests")
    }

    async fn run_media(&self, _id: &str, _payload: &SpawnPayload, _generation: u64) -> Result<(), String> {
        self.outcome.clone()
    }
}

fn make_media_manager(
    outcome: Result<(), String>,
) -> (
    QueueManager<tauri::test::MockRuntime>,
    std::sync::mpsc::Receiver<String>,
) {
    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let (event_tx, event_rx) = std::sync::mpsc::channel();
    app.handle().listen("download-state", move |event| {
        let _ = event_tx.send(event.payload().to_string());
    });
    let spawner: Arc<dyn SidecarSpawner> = Arc::new(FixedMediaSpawner { outcome });
    let manager = QueueManager::test_new(app.handle().clone(), 1, spawner);
    (manager, event_rx)
}

fn emitted_statuses(event_rx: &std::sync::mpsc::Receiver<String>) -> Vec<String> {
    event_rx
        .try_iter()
        .filter_map(|payload| serde_json::from_str::<serde_json::Value>(&payload).ok())
        .filter_map(|payload| payload.get("status")?.as_str().map(str::to_string))
        .collect()
}

#[tokio::test]
async fn media_terminal_error_emits_failed_without_completed() {
    let (manager, event_rx) = make_media_manager(Err("terminal media failure".to_string()));
    let manager = Arc::new(manager);
    manager.push(media_task("media-failed")).await.unwrap();
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };

    tokio::time::sleep(Duration::from_millis(100)).await;
    let statuses = emitted_statuses(&event_rx);
    assert!(statuses.iter().any(|status| status == "downloading"));
    assert!(statuses.iter().any(|status| status == "failed"));
    assert!(!statuses.iter().any(|status| status == "completed"));
    assert_eq!(manager.available_permits(), 1);

    dispatcher.abort();
}

#[tokio::test]
async fn media_cancellation_does_not_emit_completed() {
    let (manager, event_rx) = make_media_manager(Err(MEDIA_RUN_CANCELLED.to_string()));
    let manager = Arc::new(manager);
    manager.push(media_task("media-cancelled")).await.unwrap();
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };

    tokio::time::sleep(Duration::from_millis(100)).await;
    let statuses = emitted_statuses(&event_rx);
    assert!(!statuses.iter().any(|status| status == "failed"));
    assert!(!statuses.iter().any(|status| status == "completed"));
    assert_eq!(manager.available_permits(), 1);
    assert!(!manager.is_registered("media-cancelled").await);

    dispatcher.abort();
}

#[tokio::test]
async fn aria2_permit_survives_rpc_return() {
    let (mgr, spawner) = make_manager(1);
    let mgr_arc = Arc::new(mgr);
    mgr_arc.push(aria2_task("a")).await.unwrap();
    let handle = {
        let mgr_clone = Arc::clone(&mgr_arc);
        tokio::spawn(async move { mgr_clone.run_dispatcher().await })
    };

    // Dispatcher acquires the single permit, parks it, calls add_uri (returns
    // instantly). The permit must STAY parked.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        mgr_arc.available_permits(),
        0,
        "permit must remain parked while aria2 download is notionally running"
    );

    // Now simulate aria2 completion: release_permit frees the slot.
    mgr_arc.release_permit("a").await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        mgr_arc.available_permits(),
        1,
        "release frees the parked permit"
    );

    handle.abort();
}

#[tokio::test]
async fn aria2_does_not_emit_downloading_before_gid_mapping() {
    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let (gid_started_tx, gid_started_rx) = tokio::sync::oneshot::channel();
    let spawner = Arc::new(DelayedAria2Spawner::new(gid_started_tx));
    let (event_tx, event_rx) = std::sync::mpsc::channel();
    app.handle().listen("download-state", move |event| {
        let _ = event_tx.send(event.payload().to_string());
    });
    let manager = Arc::new(QueueManager::test_new(app.handle().clone(), 1, spawner));
    manager.push(aria2_task("delayed-start")).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };

    gid_started_rx
        .await
        .expect("add_uri should begin before the delayed GID is returned");
    let early_statuses = emitted_statuses(&event_rx);
    assert!(
        !early_statuses.iter().any(|status| status == "downloading"),
        "a queued task must not be reported as downloading before its GID is mapped"
    );

    timeout(Duration::from_secs(1), async {
        loop {
            if manager.aria2_gid_for_download("delayed-start").is_some() {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the delayed GID should eventually be mapped");
    timeout(Duration::from_secs(1), async {
        loop {
            if emitted_statuses(&event_rx)
                .iter()
                .any(|status| status == "downloading")
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the transfer should become downloading only after its GID is owned");

    manager.release_permit("delayed-start").await;
    dispatcher.abort();
}

#[tokio::test]
async fn failed_refresh_that_leaves_gid_paused_releases_permit_but_keeps_resume_mapping() {
    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let spawner = Arc::new(RefreshOutcomeSpawner {
        outcome: Aria2RefreshOutcome::Paused,
        refresh_calls: AtomicUsize::new(0),
    });
    let manager = Arc::new(QueueManager::test_new(
        app.handle().clone(),
        1,
        Arc::clone(&spawner) as Arc<dyn SidecarSpawner>,
    ));
    manager.push(aria2_task("refresh-paused")).await.unwrap();
    assert!(manager.ensure_aria2_permit("refresh-paused").await);
    manager
        .remember_gid("refresh-paused".to_string(), "gid-refresh-paused".to_string())
        .await;

    let epoch = manager.current_aria2_control_epoch("refresh-paused").await;
    manager
        .refresh_aria2_connections("refresh-paused", "gid-refresh-paused", epoch)
        .await
        .unwrap();

    assert_eq!(spawner.refresh_calls.load(Ordering::SeqCst), 1);
    assert_eq!(manager.available_permits(), 1);
    assert!(!manager.has_active_permit("refresh-paused").await);
    assert_eq!(
        manager.aria2_gid_for_download("refresh-paused").as_deref(),
        Some("gid-refresh-paused")
    );
    assert!(manager.is_registered("refresh-paused").await);
}

#[tokio::test]
async fn connection_recovery_recreates_gid_without_releasing_transfer_permit() {
    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let spawner = Arc::new(RecreateSpawner::new(false));
    let manager = Arc::new(QueueManager::test_new(
        app.handle().clone(),
        1,
        Arc::clone(&spawner) as Arc<dyn SidecarSpawner>,
    ));
    manager.push(aria2_task("recreate")).await.unwrap();
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };

    timeout(Duration::from_secs(1), async {
        loop {
            if manager.aria2_gid_for_download("recreate").as_deref() == Some("gid-recreate-old") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("initial gid should be mapped");

    let epoch = manager.current_aria2_control_epoch("recreate").await;
    manager
        .refresh_aria2_connections("recreate", "gid-recreate-old", epoch)
        .await
        .unwrap();

    assert_eq!(spawner.recreate_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        manager.aria2_gid_for_download("recreate").as_deref(),
        Some("gid-recreate-new")
    );
    assert!(manager.has_active_permit("recreate").await);
    assert_eq!(manager.available_permits(), 0);

    manager.release_permit("recreate").await;
    dispatcher.abort();
}

#[tokio::test]
async fn stale_recreated_gid_is_removed_without_rebinding_or_leaking_permit() {
    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let spawner = Arc::new(RecreateSpawner::new(true));
    let manager = Arc::new(QueueManager::test_new(
        app.handle().clone(),
        1,
        Arc::clone(&spawner) as Arc<dyn SidecarSpawner>,
    ));
    manager.push(aria2_task("recreate-stale")).await.unwrap();
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };

    timeout(Duration::from_secs(1), async {
        loop {
            if manager.aria2_gid_for_download("recreate-stale").as_deref()
                == Some("gid-recreate-old")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("initial gid should be mapped");

    let epoch = manager.current_aria2_control_epoch("recreate-stale").await;
    let refresh = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move {
            manager
                .refresh_aria2_connections("recreate-stale", "gid-recreate-old", epoch)
                .await
        })
    };
    timeout(Duration::from_secs(1), spawner.recreate_started.notified())
        .await
        .expect("recreation should reach its async boundary");
    manager.next_aria2_control_epoch("recreate-stale").await;
    spawner.release_recreate.notify_one();
    refresh.await.unwrap().unwrap();

    assert_eq!(spawner.remove_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        manager.aria2_gid_for_download("recreate-stale").as_deref(),
        Some("gid-recreate-old")
    );
    assert!(manager.has_active_permit("recreate-stale").await);
    assert_eq!(manager.available_permits(), 0);

    manager.release_permit("recreate-stale").await;
    dispatcher.abort();
}

#[tokio::test]
async fn unavailable_recreated_gid_retires_stale_lifecycle_for_manual_resume() {
    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let spawner = Arc::new(RecreateSpawner::new(false));
    spawner.set_outcome(Aria2RecreateOutcome::Unavailable(
        "aria2.addUri unavailable".to_string(),
    ));
    let manager = Arc::new(QueueManager::test_new(
        app.handle().clone(),
        1,
        Arc::clone(&spawner) as Arc<dyn SidecarSpawner>,
    ));
    manager.push(aria2_task("recreate-unavailable")).await.unwrap();
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };

    timeout(Duration::from_secs(1), async {
        loop {
            if manager
                .aria2_gid_for_download("recreate-unavailable")
                .as_deref()
                == Some("gid-recreate-old")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("initial gid should be mapped");

    let epoch = manager.current_aria2_control_epoch("recreate-unavailable").await;
    manager
        .refresh_aria2_connections("recreate-unavailable", "gid-recreate-old", epoch)
        .await
        .unwrap();

    assert_eq!(manager.aria2_gid_for_download("recreate-unavailable"), None);
    assert!(!manager.has_active_permit("recreate-unavailable").await);
    assert!(!manager.is_registered("recreate-unavailable").await);
    assert_eq!(manager.available_permits(), 1);

    dispatcher.abort();
}

#[tokio::test]
async fn stale_refresh_observation_cannot_touch_a_newer_control_epoch() {
    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let spawner = Arc::new(RefreshOutcomeSpawner {
        outcome: Aria2RefreshOutcome::Resumed,
        refresh_calls: AtomicUsize::new(0),
    });
    let manager = Arc::new(QueueManager::test_new(
        app.handle().clone(),
        1,
        Arc::clone(&spawner) as Arc<dyn SidecarSpawner>,
    ));
    manager.push(aria2_task("refresh-stale")).await.unwrap();
    assert!(manager.ensure_aria2_permit("refresh-stale").await);
    manager
        .remember_gid("refresh-stale".to_string(), "gid-refresh-stale".to_string())
        .await;
    let stale_epoch = manager.current_aria2_control_epoch("refresh-stale").await;
    manager.next_aria2_control_epoch("refresh-stale").await;

    manager
        .refresh_aria2_connections("refresh-stale", "gid-refresh-stale", stale_epoch)
        .await
        .unwrap();

    assert_eq!(spawner.refresh_calls.load(Ordering::SeqCst), 0);
    assert!(manager.has_active_permit("refresh-stale").await);
}

#[tokio::test]
async fn transient_aria2_error_reissues_after_backoff() {
    use firelink_lib::queue::PendingOutcome;

    let (mgr, spawner) = make_manager(1);
    let manager = Arc::new(mgr);
    let mut task = aria2_task("retry");
    task.payload.max_tries = Some(1);
    manager.push(task).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 1);

    manager
        .handle_aria2_event(
            "gid-1",
            PendingOutcome::Error(
                "aria2 error code 1: Failed to receive data, cause: protocol error".to_string(),
            ),
        )
        .await;

    timeout(Duration::from_secs(4), async {
        loop {
            if spawner.add_uri_calls.load(Ordering::SeqCst) >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("transient aria2 errors must retry after backoff");

    manager
        .handle_aria2_event(
            "gid-2",
            PendingOutcome::Error("SSL/TLS handshake failure: protocol error".to_string()),
        )
        .await;
    assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 2);
    assert!(manager.aria2_gid_for_download("retry").is_none());
    assert_eq!(manager.available_permits(), 1);

    manager.release_permit("retry").await;
    dispatcher.abort();
}

#[tokio::test]
async fn resolver_failure_retries_without_entering_blocking_system_dns() {
    use firelink_lib::queue::PendingOutcome;

    let (mgr, spawner) = make_manager(1);
    let manager = Arc::new(mgr);
    let mut task = aria2_task("resolver-fallback");
    task.payload.max_tries = Some(1);
    task.payload.headers = Some("X-Test: retained".to_string());
    manager.push(task).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), async {
        loop {
            if spawner.add_uri_calls.load(Ordering::SeqCst) >= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("initial transfer should be admitted");

    let resolver_error = PendingOutcome::Error(
        "aria2 error code 19: Name resolution failed: Could not contact DNS servers".to_string(),
    );
    manager
        .handle_aria2_event("gid-1", resolver_error.clone())
        .await;
    manager.handle_aria2_event("gid-1", resolver_error).await;

    timeout(Duration::from_secs(4), async {
        loop {
            if spawner.add_uri_calls.load(Ordering::SeqCst) >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("resolver failure should re-add once on the non-blocking resolver");
    assert_eq!(
        *spawner.add_transfer_context.lock().unwrap(),
        vec![
            (Some("X-Test: retained".to_string()), None, None),
            (Some("X-Test: retained".to_string()), None, None),
        ]
    );
    assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 2);

    // The configured retry budget is exhausted after one non-blocking retry.
    // A repeated DNS error must terminate without entering system DNS or
    // scheduling another add.
    manager
        .handle_aria2_event(
            "gid-2",
            PendingOutcome::Error(
                "aria2 error code 19: Name resolution failed: Could not contact DNS servers"
                    .to_string(),
            ),
        )
        .await;
    assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 2);
    assert!(manager.aria2_gid_for_download("resolver-fallback").is_none());
    assert_eq!(manager.available_permits(), 1);

    dispatcher.abort();
}

#[tokio::test]
async fn duplicate_transient_events_schedule_only_one_retry_worker() {
    use firelink_lib::queue::PendingOutcome;

    let (mgr, spawner) = make_manager(1);
    let manager = Arc::new(mgr);
    let mut task = aria2_task("duplicate-retry");
    task.payload.max_tries = Some(1);
    manager.push(task).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;

    let error = PendingOutcome::Error(
        "aria2 error code 1: Failed to receive data, cause: protocol error".to_string(),
    );
    manager.handle_aria2_event("gid-1", error.clone()).await;
    manager.handle_aria2_event("gid-1", error).await;

    timeout(Duration::from_secs(4), async {
        loop {
            if spawner.add_uri_calls.load(Ordering::SeqCst) >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("one retry should be issued");
    assert_eq!(
        spawner.add_uri_calls.load(Ordering::SeqCst),
        2,
        "duplicate terminal events must not create duplicate aria2 jobs"
    );

    manager
        .handle_aria2_event(
            "gid-2",
            PendingOutcome::Error("HTTP 404 Not Found".to_string()),
        )
        .await;
    dispatcher.abort();
}

#[tokio::test]
async fn stale_retry_worker_cannot_reenter_after_new_control_epoch() {
    use firelink_lib::queue::PendingOutcome;

    let (mgr, spawner) = make_manager(1);
    let manager = Arc::new(mgr);
    let mut task = aria2_task("stale-retry");
    task.payload.max_tries = Some(1);
    manager.push(task).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    manager
        .handle_aria2_event(
            "gid-1",
            PendingOutcome::Error(
                "aria2 error code 1: Failed to receive data, cause: protocol error".to_string(),
            ),
        )
        .await;

    // Simulate a newer pause/resume lifecycle while the old worker is in its
    // cancel-safe backoff. Clearing the reusable cancellation flag must not
    // revive the worker because its control epoch is stale.
    manager.next_aria2_control_epoch("stale-retry").await;
    manager.allow_aria2_retries("stale-retry").await;
    tokio::time::sleep(Duration::from_secs(3)).await;

    assert_eq!(
        spawner.add_uri_calls.load(Ordering::SeqCst),
        1,
        "a retry worker from an older lifecycle must not add a new gid"
    );
    manager.release_permit("stale-retry").await;
    dispatcher.abort();
}

#[tokio::test]
async fn completion_event_for_retrying_gid_cannot_release_new_lifecycle_permit() {
    use firelink_lib::queue::PendingOutcome;

    let (mgr, _spawner) = make_manager(1);
    let manager = Arc::new(mgr);
    let mut task = aria2_task("retry-complete-race");
    task.payload.max_tries = Some(1);
    manager.push(task).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), async {
        loop {
            if manager.aria2_gid_for_download("retry-complete-race").as_deref()
                == Some("gid-1")
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("initial transfer should own its GID before terminal events are injected");
    manager
        .handle_aria2_event(
            "gid-1",
            PendingOutcome::Error(
                "aria2 error code 1: Failed to receive data, cause: protocol error".to_string(),
            ),
        )
        .await;
    manager
        .handle_aria2_event("gid-1", PendingOutcome::Complete)
        .await;
    assert_eq!(
        manager.available_permits(),
        0,
        "a duplicate completion for the retrying GID must not free the permit"
    );

    timeout(Duration::from_secs(4), async {
        loop {
            if manager.aria2_gid_for_download("retry-complete-race").as_deref()
                == Some("gid-2")
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("retry should install the replacement GID before accepting its completion");
    manager
        .handle_aria2_event("gid-1", PendingOutcome::Complete)
        .await;
    assert_eq!(
        manager.available_permits(),
        0,
        "a terminal event from the retired GID must not release the replacement lifecycle permit"
    );
    manager
        .handle_aria2_event("gid-2", PendingOutcome::Complete)
        .await;
    timeout(Duration::from_secs(1), async {
        loop {
            if manager.available_permits() == 1
                && manager
                    .aria2_gid_for_download("retry-complete-race")
                    .is_none()
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("replacement completion should retire its mapping and release the parked permit");
    dispatcher.abort();
}

#[tokio::test]
async fn initial_aria2_add_failure_releases_registry_for_restart() {
    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let spawner = Arc::new(FailFirstAria2Spawner::new());
    let manager = Arc::new(QueueManager::test_new(
        app.handle().clone(),
        1,
        spawner.clone(),
    ));
    manager
        .push_with_generation(aria2_task("initial-failure"), 1)
        .await
        .unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), async {
        loop {
            if !manager.is_registered("initial-failure").await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("failed initial addUri must release the registry id");

    manager
        .push_with_generation(aria2_task("initial-failure"), 2)
        .await
        .expect("the same download must be restartable after initial add failure");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 2);
    manager.release_permit("initial-failure").await;
    dispatcher.abort();
}

#[tokio::test]
async fn late_initial_gid_cannot_attach_to_a_newer_lifecycle() {
    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let (gid_started_tx, gid_started_rx) = tokio::sync::oneshot::channel();
    let spawner = Arc::new(DelayedAria2Spawner::new(gid_started_tx));
    let manager = Arc::new(QueueManager::test_new(
        app.handle().clone(),
        1,
        spawner.clone(),
    ));
    manager
        .push_with_generation(aria2_task("dispatch-race"), 1)
        .await
        .unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    gid_started_rx.await.expect("first addUri should start");

    // Model pause while the first addUri is still resolving, followed by a
    // new enqueue for the same frontend download id.
    manager.next_aria2_control_epoch("dispatch-race").await;
    manager.cancel_aria2_retries("dispatch-race").await;
    manager.clear_aria2_retry_state("dispatch-race").await;
    manager.release_permit("dispatch-race").await;
    manager.release_registered_id("dispatch-race").await;
    manager
        .push_with_generation(aria2_task("dispatch-race"), 2)
        .await
        .unwrap();

    timeout(Duration::from_secs(1), async {
        loop {
            if manager.aria2_gid_for_download("dispatch-race").as_deref() == Some("gid-2") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("new lifecycle should own the mapped gid");
    tokio::time::sleep(Duration::from_millis(100)).await;

    assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 2);
    assert_eq!(
        spawner.remove_uri_calls.load(Ordering::SeqCst),
        1,
        "the late gid from the old lifecycle must be removed"
    );
    assert_eq!(
        manager.aria2_gid_for_download("dispatch-race").as_deref(),
        Some("gid-2")
    );
    manager.release_permit("dispatch-race").await;
    dispatcher.abort();
}

#[tokio::test]
async fn transient_error_buffered_before_gid_mapping_still_retries() {
    use firelink_lib::queue::PendingOutcome;

    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let (gid_started_tx, gid_started_rx) = tokio::sync::oneshot::channel();
    let spawner = Arc::new(DelayedAria2Spawner::new(gid_started_tx));
    let manager = Arc::new(QueueManager::test_new(
        app.handle().clone(),
        1,
        spawner.clone(),
    ));
    let mut task = aria2_task("early-error");
    task.payload.max_tries = Some(1);
    manager.push(task).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    gid_started_rx.await.expect("initial addUri should start");
    manager
        .handle_aria2_event(
            "late-gid",
            PendingOutcome::Error(
                "aria2 error code 1: Failed to receive data, cause: protocol error".to_string(),
            ),
        )
        .await;

    timeout(Duration::from_secs(4), async {
        loop {
            if spawner.add_uri_calls.load(Ordering::SeqCst) >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the buffered transient error must enter the retry loop");

    manager
        .handle_aria2_event(
            "gid-2",
            PendingOutcome::Error("HTTP 404 Not Found".to_string()),
        )
        .await;
    dispatcher.abort();
}

#[tokio::test]
async fn gid_completion_before_store_buffers_and_reconciles() {
    use firelink_lib::queue::PendingOutcome;

    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let (add_uri_started_tx, add_uri_started_rx) = tokio::sync::oneshot::channel();
    let (release_add_uri_tx, release_add_uri_rx) = tokio::sync::oneshot::channel();
    let spawner = Arc::new(GatedAria2Spawner::new(
        add_uri_started_tx,
        release_add_uri_rx,
    ));
    let manager = Arc::new(QueueManager::test_new(
        app.handle().clone(),
        1,
        spawner.clone(),
    ));
    manager.push(aria2_task("a")).await.unwrap();
    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };
    timeout(Duration::from_secs(1), add_uri_started_rx)
        .await
        .expect("addUri should be in flight before its GID is stored")
        .expect("dispatcher should report the addUri start");

    // A real completion can arrive after Aria2 accepts the transfer but before
    // the dispatcher installs its GID mapping. Hold addUri in flight so this
    // ordering is deterministic and the event targets the eventual GID.
    manager
        .handle_aria2_event("gated-gid-1", PendingOutcome::Complete)
        .await;
    assert_eq!(manager.available_permits(), 0);
    assert!(manager.aria2_gid_for_download("a").is_none());

    release_add_uri_tx
        .send(())
        .expect("release the controlled addUri response");
    timeout(Duration::from_secs(1), async {
        loop {
            if manager.available_permits() == 1
                && manager.aria2_gid_for_download("a").is_none()
                && !manager.has_active_permit("a").await
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("buffered completion should be reconciled after the matching GID is stored");
    assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 1);

    dispatcher.abort();
}

#[tokio::test]
async fn aria2_completion_forgets_gid_and_releases_permit() {
    use firelink_lib::queue::PendingOutcome;

    let (mgr, _spawner) = make_manager(1);
    let permit = mgr.acquire_permit().await;
    mgr.park_permit("a", permit.unwrap()).await;
    mgr.remember_gid("a".to_string(), "gid-a".to_string()).await;

    mgr.apply_completion("a", PendingOutcome::Complete).await;

    assert!(mgr.aria2_gid_for_download("a").is_none());
    assert_eq!(mgr.available_permits(), 1);
}

#[tokio::test]
async fn late_aria2_gid_after_cancellation_is_removed_without_leaking_permit() {
    let app = mock_builder()
        .build(mock_context(noop_assets()))
        .expect("mock app");
    let (gid_started_tx, gid_started_rx) = tokio::sync::oneshot::channel();
    let spawner = Arc::new(DelayedAria2Spawner::new(gid_started_tx));
    let manager = Arc::new(QueueManager::test_new(
        app.handle().clone(),
        1,
        spawner.clone(),
    ));
    manager.push(aria2_task("late")).await.unwrap();

    let dispatcher = {
        let manager = Arc::clone(&manager);
        tokio::spawn(async move { manager.run_dispatcher().await })
    };

    gid_started_rx.await.expect("add_uri should start");
    manager.cancel_aria2_retries("late").await;
    manager.release_registered_id("late").await;
    manager.release_permit("late").await;

    timeout(Duration::from_secs(1), manager.wait_for_aria2_dispatch("late"))
        .await
        .expect("late dispatch must be fully removed before it is considered finished");

    assert!(manager.aria2_gid_for_download("late").is_none());
    assert_eq!(manager.available_permits(), 1);
    assert_eq!(spawner.remove_uri_calls.load(Ordering::SeqCst), 1);

    dispatcher.abort();
}

#[tokio::test]
async fn move_up_down_reorders_pending() {
    use firelink_lib::ipc::QueueDirection;

    let (mgr, _spawner) = make_manager(3);
    let mgr_arc = Arc::new(mgr);
    mgr_arc.push(sample_task("a")).await.unwrap();
    mgr_arc.push(sample_task("b")).await.unwrap();
    mgr_arc.push(sample_task("c")).await.unwrap();

    mgr_arc
        .move_in_queue("c", "main", QueueDirection::Down)
        .await;
    assert_eq!(mgr_arc.pending_order(None).await, vec!["a", "b", "c"]);

    mgr_arc.move_in_queue("c", "main", QueueDirection::Up).await;
    assert_eq!(mgr_arc.pending_order(None).await, vec!["a", "c", "b"]);

    mgr_arc
        .move_in_queue("a", "main", QueueDirection::Down)
        .await;
    assert_eq!(mgr_arc.pending_order(None).await, vec!["c", "a", "b"]);

    mgr_arc.move_in_queue("c", "main", QueueDirection::Up).await;
    assert_eq!(mgr_arc.pending_order(None).await, vec!["c", "a", "b"]);
}

#[tokio::test]
async fn multi_move_reorders_selected_items_as_one_atomic_block() {
    use firelink_lib::ipc::QueueDirection;

    let (mgr, _spawner) = make_manager(3);
    for id in ["a", "b", "c", "d", "e"] {
        mgr.push(sample_task(id)).await.unwrap();
    }

    let selected = vec!["b".to_string(), "d".to_string()];
    assert_eq!(
        mgr.move_many_in_queue(&selected, "main", QueueDirection::Up)
            .await,
        vec!["b", "d", "a", "c", "e"]
    );
    assert_eq!(
        mgr.move_many_in_queue(&selected, "main", QueueDirection::Down)
            .await,
        vec!["a", "b", "d", "c", "e"]
    );
}

#[tokio::test]
async fn multi_move_down_moves_sparse_selection_one_position_and_respects_boundary() {
    use firelink_lib::ipc::QueueDirection;

    let (mgr, _spawner) = make_manager(3);
    for id in ["a", "b", "c", "d", "e"] {
        mgr.push(sample_task(id)).await.unwrap();
    }

    let selected = vec!["b".to_string(), "d".to_string()];
    assert_eq!(
        mgr.move_many_in_queue(&selected, "main", QueueDirection::Down)
            .await,
        vec!["a", "c", "b", "d", "e"]
    );

    let bottom_selection = vec!["d".to_string(), "e".to_string()];
    assert_eq!(
        mgr.move_many_in_queue(&bottom_selection, "main", QueueDirection::Down)
            .await,
        vec!["a", "c", "b", "d", "e"]
    );
}

#[tokio::test]
async fn direction_move_keeps_the_queue_order_for_an_unsorted_selection() {
    use firelink_lib::ipc::QueueDirection;

    let (mgr, _spawner) = make_manager(3);
    for id in ["a", "b", "c", "d", "e"] {
        mgr.push(sample_task(id)).await.unwrap();
    }

    let selected = vec!["d".to_string(), "b".to_string()];
    assert_eq!(
        mgr.move_many_in_queue(&selected, "main", QueueDirection::Up)
            .await,
        vec!["b", "d", "a", "c", "e"]
    );
}

#[tokio::test]
async fn target_move_reorders_a_selected_block_and_clamps_the_target() {
    use firelink_lib::ipc::QueueDirection;

    let (mgr, _spawner) = make_manager(3);
    for id in ["a", "b", "c", "d", "e"] {
        mgr.push(sample_task(id)).await.unwrap();
    }

    let selected = vec!["b".to_string(), "d".to_string()];
    assert_eq!(
        mgr.move_many_in_queue_to(&selected, "main", 1).await,
        vec!["a", "b", "d", "c", "e"]
    );
    assert_eq!(
        mgr.move_many_in_queue_to(&selected, "main", usize::MAX).await,
        vec!["a", "c", "e", "b", "d"]
    );

    // The original direction API remains unchanged for keyboard/button moves.
    assert_eq!(
        mgr.move_many_in_queue(&selected, "main", QueueDirection::Up)
            .await,
        vec!["a", "c", "b", "d", "e"]
    );
}

#[tokio::test]
async fn target_move_preserves_the_explicit_selection_order() {
    let (mgr, _spawner) = make_manager(3);
    for id in ["a", "b", "c", "d", "e"] {
        mgr.push(sample_task(id)).await.unwrap();
    }

    let selected = vec!["d".to_string(), "b".to_string()];
    assert_eq!(
        mgr.move_many_in_queue_to(&selected, "main", 0).await,
        vec!["d", "b", "a", "c", "e"]
    );
}

#[tokio::test]
async fn target_move_deduplicates_ids_without_dropping_pending_tasks() {
    let (mgr, _spawner) = make_manager(3);
    for id in ["a", "b", "c", "d"] {
        mgr.push(sample_task(id)).await.unwrap();
    }

    let selected = vec!["c".to_string(), "c".to_string(), "b".to_string()];
    assert_eq!(
        mgr.move_many_in_queue_to(&selected, "main", 0).await,
        vec!["c", "b", "a", "d"]
    );
    assert_eq!(mgr.pending_order(None).await.len(), 4);
}

#[tokio::test]
async fn moving_one_queue_does_not_reorder_another_queue() {
    use firelink_lib::ipc::QueueDirection;

    let (mgr, _spawner) = make_manager(3);
    let mut a1 = sample_task("a1");
    a1.queue_id = "a".to_string();
    let mut b1 = sample_task("b1");
    b1.queue_id = "b".to_string();
    let mut a2 = sample_task("a2");
    a2.queue_id = "a".to_string();
    let mut b2 = sample_task("b2");
    b2.queue_id = "b".to_string();
    mgr.push(a1).await.unwrap();
    mgr.push(b1).await.unwrap();
    mgr.push(a2).await.unwrap();
    mgr.push(b2).await.unwrap();

    assert_eq!(
        mgr.move_in_queue("a2", "a", QueueDirection::Up).await,
        vec!["a2", "a1"]
    );
    assert_eq!(mgr.pending_order(Some("b")).await, vec!["b1", "b2"]);
}

#[tokio::test]
async fn notify_fires_on_push_and_release() {
    let (mgr, _spawner) = make_manager(1);
    let mgr_arc = Arc::new(mgr);

    let permit = mgr_arc.acquire_permit().await;
    mgr_arc.park_permit("a", permit.unwrap()).await;

    let handle = {
        let mgr_clone = Arc::clone(&mgr_arc);
        tokio::spawn(async move { mgr_clone.run_dispatcher().await })
    };

    mgr_arc.push(sample_task("x")).await.unwrap();
    let dispatched = timeout(Duration::from_millis(150), async {
        loop {
            if mgr_arc.available_permits() == 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await;
    assert!(dispatched.is_ok(), "push must wake the idle dispatcher");

    handle.abort();
}

#[tokio::test]
async fn prop_queue_manager_state_machine_preserves_permits_and_epochs() {
    use firelink_lib::queue::PendingOutcome;

    let mut seed: u64 = 0xA5A5_5A5A_1234_5678;
    let mut next_u64 = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };

    for trial in 0..40 {
        let cap = ((next_u64() % 3) + 1) as usize;
        let (mgr, _spawner) = make_manager(cap);
        let mgr = Arc::new(mgr);
        let handle = {
            let mgr_clone = Arc::clone(&mgr);
            tokio::spawn(async move { mgr_clone.run_dispatcher().await })
        };

        let mut current_cap = cap;
        let mut next_id = 0usize;
        let mut known_ids: Vec<String> = Vec::new();
        for _step in 0..25 {
            match next_u64() % 5 {
                0 => {
                    next_id += 1;
                    let id = format!("prop-{trial}-{next_id}");
                    let mut task = sample_task(&id);
                    task.queue_id = if next_u64() % 2 == 0 {
                        "q1".to_string()
                    } else {
                        "q2".to_string()
                    };
                    if mgr.push(task).await.is_ok() {
                        known_ids.push(id);
                    }
                }
                1 => {
                    if let Some(id) = known_ids.get((next_u64() as usize) % known_ids.len().max(1)).cloned() {
                        mgr.cancel_aria2_retries(&id).await;
                        let _ = mgr.remove_from_pending(&id).await;
                    }
                }
                2 => {
                    if let Some(id) = known_ids.get((next_u64() as usize) % known_ids.len().max(1)).cloned() {
                        if let Some(gid) = mgr.aria2_gid_for_download(&id) {
                            let outcome = if next_u64() % 2 == 0 {
                                PendingOutcome::Complete
                            } else {
                                PendingOutcome::Error("synthetic failure".to_string())
                            };
                            mgr.handle_aria2_event(&gid, outcome).await;
                        }
                    }
                }
                3 => {
                    current_cap = ((next_u64() % 4) + 1) as usize;
                    mgr.set_capacity(current_cap);
                }
                _ => {
                    tokio::task::yield_now().await;
                }
            }
        }

        // Lazy shrink leaves unretired slots in the semaphore. The queue
        // can have at least current_cap free slots while a dispatch still
        // holds a permit and has yet to publish its GID.
        timeout(Duration::from_secs(5), async {
            loop {
                for id in &known_ids {
                    let _ = mgr.remove_from_pending(id).await;
                    if let Some(gid) = mgr.aria2_gid_for_download(id) {
                        mgr.handle_aria2_event(&gid, PendingOutcome::Complete).await;
                    }
                }
                if mgr.pending_order(None).await.is_empty()
                    && mgr.available_permits() == current_cap + mgr.slots_to_retire_load()
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("original tasks did not drain in trial {trial}"));

        // With all original permits returned, one admission retires all
        // remaining debt before taking a slot for the new task.
        if mgr.slots_to_retire_load() > 0 {
            let drain_id = format!("prop-drain-{trial}");
            mgr.push(sample_task(&drain_id)).await.unwrap();
            let gid = timeout(Duration::from_secs(5), async {
                loop {
                    if let Some(gid) = mgr.aria2_gid_for_download(&drain_id) {
                        break gid;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("drain task was not admitted in trial {trial}"));
            mgr.handle_aria2_event(&gid, PendingOutcome::Complete).await;
        }
        assert_eq!(mgr.slots_to_retire_load(), 0, "retirement debt in trial {trial}");
        assert_eq!(
            mgr.available_permits(),
            current_cap,
            "all permits must be returned after draining trial {trial}"
        );
        handle.abort();
    }
}

#[tokio::test]
async fn direct_magnet_followed_by_rejects_escaping_or_duplicate_child_files() {
    let (mgr, _spawner) = make_manager(1);
    let escaping_status = serde_json::json!({
        "dir": "/tmp/downloads",
        "files": [
            { "path": "/etc/passwd" }
        ]
    });
    let err = mgr
        .validate_aria2_magnet_child_files("mag-1", &escaping_status)
        .expect_err("path outside download dir must be rejected");
    assert!(err.contains("escapes"), "unexpected error: {err}");

    let dup_status = serde_json::json!({
        "dir": "/tmp/downloads",
        "files": [
            { "path": "/tmp/downloads/Bundle/Readme.txt" },
            { "path": "/tmp/downloads/Bundle/readme.txt" }
        ]
    });
    let dup_err = mgr
        .validate_aria2_magnet_child_files("mag-2", &dup_status)
        .expect_err("case-colliding magnet child files must be rejected");
    assert!(dup_err.contains("duplicate"), "unexpected error: {dup_err}");

    let valid_status = serde_json::json!({
        "dir": "/tmp/downloads",
        "files": [
            { "path": "/tmp/downloads/Bundle/movie.mkv" },
            { "path": "/tmp/downloads/Bundle/subs/en.srt" }
        ]
    });
    mgr.validate_aria2_magnet_child_files("mag-3", &valid_status)
        .expect("valid contained magnet child files must pass");

    let relative_status = serde_json::json!({
        "dir": "/tmp/downloads",
        "files": [
            { "path": "Bundle/movie.mkv" },
            { "path": "Bundle/subs/en.srt" }
        ]
    });
    mgr.validate_aria2_magnet_child_files("mag-4", &relative_status)
        .expect("relative magnet child paths alongside dir must pass");

    let collision_status = serde_json::json!({
        "dir": "/tmp/downloads",
        "files": [
            { "path": "/tmp/downloads/Bundle/sub" },
            { "path": "/tmp/downloads/Bundle/sub/file.txt" }
        ]
    });
    let collision_err = mgr
        .validate_aria2_magnet_child_files("mag-5", &collision_status)
        .expect_err("file/directory prefix collision must be rejected");
    assert!(
        collision_err.contains("collision"),
        "unexpected error: {collision_err}"
    );

    let temp_base = tempfile::tempdir().expect("tempdir");
    let canonical_base = std::fs::canonicalize(temp_base.path()).expect("canonical base");
    let symlink_status = serde_json::json!({
        "dir": temp_base.path().to_string_lossy(),
        "files": [
            { "path": canonical_base.join("Bundle/movie.mkv").to_string_lossy() }
        ]
    });
    mgr.validate_aria2_magnet_child_files("mag-6", &symlink_status)
        .expect("canonicalized symlink base dir must be accepted");

    let traversal_under_symlink = serde_json::json!({
        "dir": temp_base.path().to_string_lossy(),
        "files": [
            { "path": format!("{}/../escape.txt", canonical_base.display()) }
        ]
    });
    mgr.validate_aria2_magnet_child_files("mag-7", &traversal_under_symlink)
        .expect_err("parent traversal under symlinked base dir must still be rejected");
}

#[tokio::test]
async fn prop_queue_moves_are_bijections_and_isolate_other_queues() {
    use firelink_lib::ipc::QueueDirection;

    let mut seed: u64 = 0x369d_ea0f_31a5_3f85;
    let mut next_u64 = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };

    for trial in 0..50 {
        let (mgr, _spawner) = make_manager(1);
        let mut expected_a = Vec::new();
        let mut expected_b = Vec::new();
        for i in 0..6 {
            let id_a = format!("qa-{trial}-{i}");
            let mut ta = sample_task(&id_a);
            ta.queue_id = "a".to_string();
            mgr.push(ta).await.unwrap();
            expected_a.push(id_a);

            let id_b = format!("qb-{trial}-{i}");
            let mut tb = sample_task(&id_b);
            tb.queue_id = "b".to_string();
            mgr.push(tb).await.unwrap();
            expected_b.push(id_b);
        }

        for _ in 0..20 {
            let before_b = mgr.pending_order(Some("b")).await;
            assert_eq!(before_b, expected_b);

            let cur_a = mgr.pending_order(Some("a")).await;
            if cur_a.is_empty() {
                break;
            }
            match next_u64() % 3 {
                0 => {
                    let pick = &cur_a[(next_u64() as usize) % cur_a.len()];
                    let dir = if next_u64() % 2 == 0 {
                        QueueDirection::Up
                    } else {
                        QueueDirection::Down
                    };
                    let after_a = mgr.move_in_queue(pick, "a", dir).await;
                    let mut sorted_before = cur_a.clone();
                    let mut sorted_after = after_a.clone();
                    sorted_before.sort();
                    sorted_after.sort();
                    assert_eq!(sorted_before, sorted_after, "move_in_queue must be a bijection");
                }
                1 => {
                    let mut selected = Vec::new();
                    for id in &cur_a {
                        if next_u64() % 2 == 0 {
                            selected.push(id.clone());
                        }
                    }
                    let target = (next_u64() as usize) % (cur_a.len() + 2);
                    let after_a = mgr.move_many_in_queue_to(&selected, "a", target).await;
                    let mut sorted_before = cur_a.clone();
                    let mut sorted_after = after_a.clone();
                    sorted_before.sort();
                    sorted_after.sort();
                    assert_eq!(
                        sorted_before, sorted_after,
                        "move_many_in_queue_to must be a bijection"
                    );
                }
                _ => {
                    let pick = &cur_a[(next_u64() as usize) % cur_a.len()];
                    let _ = mgr.remove_from_pending(pick).await;
                }
            }
            assert_eq!(
                mgr.pending_order(Some("b")).await,
                expected_b,
                "moving queue a must never mutate queue b"
            );
        }
    }
}

#[tokio::test]
async fn sync_resumed_lifecycle_generation_advances_generation_and_rejects_superseded() {
    let (mgr, _spawner) = make_manager(2);
    let task = sample_task("resume-gen-1");
    mgr.push(task).await.expect("initial push should succeed");
    assert_eq!(mgr.registered_lifecycle_generation("resume-gen-1").await, Some(0));

    // Pause cancels generation 0 and advances the UI to generation 1.
    mgr.cancel_enqueue_generation("resume-gen-1", 0).await;
    assert_eq!(
        mgr.sync_resumed_lifecycle_generation("resume-gen-1", Some(0))
            .await,
        Err(()),
        "stale resume from cancelled generation must be rejected"
    );

    // Same-GID resume with generation 1 must succeed and advance the backend generation.
    assert_eq!(
        mgr.sync_resumed_lifecycle_generation("resume-gen-1", Some(1))
            .await,
        Ok(1)
    );
    assert_eq!(mgr.registered_lifecycle_generation("resume-gen-1").await, Some(1));

    // A newer pause cancelling generation 1 must reject a late retry of generation 1.
    mgr.cancel_enqueue_generation("resume-gen-1", 1).await;
    assert_eq!(
        mgr.sync_resumed_lifecycle_generation("resume-gen-1", Some(1))
            .await,
        Err(())
    );
}

#[tokio::test]
async fn queued_aria2_resume_enters_pending_and_obeys_reordering() {
    let (mgr, _spawner) = make_manager(1);
    let mgr = Arc::new(mgr);
    let mgr_for_loop = Arc::clone(&mgr);
    let handle = tokio::spawn(async move {
        mgr_for_loop.run_dispatcher().await;
    });

    // Occupy the single global slot so subsequent resumes wait in QueueManager::pending.
    let mut blocker = sample_task("blocker");
    blocker.queue_id = "q-resume".to_string();
    mgr.push(blocker).await.unwrap();
    timeout(Duration::from_secs(2), async {
        while !mgr.has_active_permit("blocker").await {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("blocker should acquire permit");

    // Seed two paused GIDs registered in QueueManager.
    for id in ["res-a", "res-b"] {
        let mut t = sample_task(id);
        t.queue_id = "q-resume".to_string();
        mgr.push(t).await.unwrap();
        mgr.remove_from_pending(id).await;
    }

    let epoch_a = mgr.next_aria2_control_epoch("res-a").await;
    let epoch_b = mgr.next_aria2_control_epoch("res-b").await;

    let mgr_a = Arc::clone(&mgr);
    let task_a = tokio::spawn(async move {
        mgr_a
            .enqueue_and_wait_for_aria2_resume_permit("res-a", "q-resume", 0, epoch_a)
            .await
    });
    timeout(Duration::from_secs(2), async {
        while !mgr.pending_order(Some("q-resume")).await.contains(&"res-a".to_string()) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("res-a should appear in pending_order");

    let mgr_b = Arc::clone(&mgr);
    let task_b = tokio::spawn(async move {
        mgr_b
            .enqueue_and_wait_for_aria2_resume_permit("res-b", "q-resume", 0, epoch_b)
            .await
    });
    timeout(Duration::from_secs(2), async {
        while mgr.pending_order(Some("q-resume")).await != vec!["res-a".to_string(), "res-b".to_string()] {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("res-a and res-b should both appear in pending_order");

    // Reorder res-b ahead of res-a while both are queued.
    let reordered = mgr
        .move_many_in_queue_to(&["res-b".to_string()], "q-resume", 0)
        .await;
    assert_eq!(reordered, vec!["res-b".to_string(), "res-a".to_string()]);

    // Releasing blocker must admit res-b first (not res-a).
    mgr.release_permit("blocker").await;
    let permit_b = timeout(Duration::from_secs(2), task_b)
        .await
        .expect("res-b should be admitted first")
        .expect("task_b join")
        .expect("res-b permit");
    assert!(
        mgr.park_aria2_permit_if_missing_for_queue("res-b", "q-resume", 0, permit_b)
            .await
    );
    assert!(
        !task_a.is_finished(),
        "res-a must remain waiting while res-b holds the single slot"
    );

    // Releasing res-b admits res-a next.
    mgr.release_permit("res-b").await;
    let permit_a = timeout(Duration::from_secs(2), task_a)
        .await
        .expect("res-a should be admitted second")
        .expect("task_a join")
        .expect("res-a permit");
    assert!(
        mgr.park_aria2_permit_if_missing_for_queue("res-a", "q-resume", 0, permit_a)
            .await
    );
    mgr.release_permit("res-a").await;
    handle.abort();
}

#[tokio::test]
async fn park_aria2_permit_for_resume_defers_while_system_action_pending() {
    use firelink_lib::queue::ParkAria2PermitOutcome;

    let (mgr, _spawner) = make_manager(1);
    let mgr = Arc::new(mgr);
    let mgr_for_loop = Arc::clone(&mgr);
    let handle = tokio::spawn(async move {
        mgr_for_loop.run_dispatcher().await;
    });

    // Seed res-sys as a registered paused download before requesting a resume permit.
    let mut blocker = sample_task("blocker-sys");
    blocker.queue_id = "q-sys".to_string();
    mgr.push(blocker).await.unwrap();
    timeout(Duration::from_secs(2), async {
        while !mgr.has_active_permit("blocker-sys").await {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("blocker should acquire permit");

    let mut seeded = sample_task("res-sys");
    seeded.queue_id = "q-sys".to_string();
    mgr.push(seeded).await.unwrap();
    mgr.remove_from_pending("res-sys").await;
    mgr.release_permit("blocker-sys").await;

    let epoch = mgr.next_aria2_control_epoch("res-sys").await;
    let permit = timeout(
        Duration::from_secs(2),
        mgr.enqueue_and_wait_for_aria2_resume_permit("res-sys", "q-sys", 0, epoch),
    )
    .await
    .expect("resume permit acquisition should succeed")
    .expect("resume permit");

    // Enter system-action pause state: parking the resume permit must defer
    // instead of reporting Stale or clobbering active permits.
    mgr.begin_system_action(true)
        .await
        .expect("begin_system_action should succeed");
    let deferred = mgr
        .park_aria2_permit_for_resume("res-sys", "q-sys", 0, permit)
        .await;
    assert_eq!(deferred, ParkAria2PermitOutcome::DeferredBySystemAction);

    // Clearing system action allows a subsequent resume permit to park cleanly.
    mgr.end_system_action();
    let epoch_after = mgr.next_aria2_control_epoch("res-sys").await;
    let permit_after = timeout(
        Duration::from_secs(2),
        mgr.enqueue_and_wait_for_aria2_resume_permit("res-sys", "q-sys", 0, epoch_after),
    )
    .await
    .expect("resume permit after system action should succeed")
    .expect("resume permit after system action");
    let parked = mgr
        .park_aria2_permit_for_resume("res-sys", "q-sys", 0, permit_after)
        .await;
    assert_eq!(parked, ParkAria2PermitOutcome::Parked);

    mgr.release_permit("res-sys").await;
    handle.abort();
}
