use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Aria2RecoveryReason {
    ZeroProgress,
    SlowThroughput,
    ConnectionPoolCollapse,
}

impl Aria2RecoveryReason {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::ZeroProgress => "zero-stall",
            Self::SlowThroughput => "slow-throughput",
            Self::ConnectionPoolCollapse => "connection-collapse",
        }
    }
}

#[derive(Default)]
pub(crate) struct Aria2ConnectionObservation {
    pub(crate) gid: String,
    pub(crate) control_epoch: u64,
    pub(crate) saw_multiple_connections: bool,
    pub(crate) healthy_speed_samples: u8,
    pub(crate) healthy_samples_since_recovery: u8,
    pub(crate) recovery_attempts: u8,
    pub(crate) slow_throughput_since: Option<Instant>,
    pub(crate) connection_pool_collapse_since: Option<Instant>,
    pub(crate) no_progress_since: Option<Instant>,
    pub(crate) last_refreshed_at: Option<Instant>,
    pub(crate) peak_speed_bytes: f64,
    pub(crate) peak_active_connections: i32,
    pub(crate) last_active_connections: Option<i32>,
    pub(crate) connection_decline_steps: u8,
    pub(crate) last_completed: u64,
    pub(crate) last_sample_at: Option<Instant>,
    pub(crate) last_logged_active_connections: Option<i32>,
    pub(crate) last_connection_logged_at: Option<Instant>,
    pub(crate) started_at: Option<Instant>,
    pub(crate) torrent_tracker_count: Option<usize>,
    pub(crate) torrent_tracker_count_loaded: bool,
    pub(crate) seeder: bool,
    pub(crate) verifying: bool,
}

pub(crate) struct Aria2ConnectionSample<'a> {
    pub(crate) gid: &'a str,
    pub(crate) control_epoch: u64,
    pub(crate) status: &'a str,
    pub(crate) total: u64,
    pub(crate) completed: u64,
    pub(crate) speed_bytes: f64,
    pub(crate) active_connections: i32,
    pub(crate) effective_connections: i32,
    pub(crate) speed_limited: bool,
    pub(crate) is_torrent: bool,
    pub(crate) file_allocation_pending: bool,
    pub(crate) now: Instant,
}

pub(crate) fn aria2_count_value(value: &serde_json::Value) -> Option<i32> {
    value
        .as_str()
        .and_then(|value| value.parse::<i64>().ok())
        .or_else(|| value.as_i64())
        .and_then(|value| i32::try_from(value).ok())
}

pub(crate) fn aria2_nonnegative_count(status_info: &serde_json::Value, key: &str) -> Option<i32> {
    status_info
        .get(key)
        .and_then(aria2_count_value)
        .filter(|value| *value >= 0)
}

pub(crate) fn aria2_active_connection_count(status_info: &serde_json::Value) -> i32 {
    aria2_nonnegative_count(status_info, "connections").unwrap_or(0)
}

pub(crate) const ARIA2_CONNECTION_RECOVERY_DELAY: Duration = Duration::from_secs(30);
pub(crate) const ARIA2_ZERO_PROGRESS_RECOVERY_DELAY: Duration = Duration::from_secs(15);
pub(crate) const ARIA2_CONNECTION_POOL_RECOVERY_DELAY: Duration = Duration::from_secs(20);
pub(crate) const ARIA2_CONNECTION_RECOVERY_COOLDOWN: Duration = Duration::from_secs(45);
pub(crate) const ARIA2_MIN_REMAINING_FOR_CONNECTION_RECOVERY: u64 = 1024 * 1024;
pub(crate) const ARIA2_MIN_PEAK_SPEED_FOR_DEGRADED_RECOVERY: f64 = 64.0 * 1024.0;
pub(crate) const ARIA2_DEGRADED_SPEED_FRACTION: f64 = 0.20;
pub(crate) const ARIA2_CONNECTION_POOL_DEGRADED_FRACTION: f64 = 0.75;
pub(crate) const ARIA2_CONNECTION_POOL_DEGRADED_SPEED_FRACTION: f64 = 0.80;
pub(crate) const ARIA2_MIN_CONNECTIONS_LOST_FOR_PARTIAL_RECOVERY: i32 = 2;
pub(crate) const ARIA2_MIN_CONNECTION_DECLINE_STEPS_FOR_PARTIAL_RECOVERY: u8 = 2;
pub(crate) const ARIA2_MIN_HEALTHY_SPEED_SAMPLES: u8 = 3;
pub(crate) const ARIA2_MAX_CONSECUTIVE_RECOVERY_ATTEMPTS: u8 = 3;
pub(crate) const ARIA2_CONNECTION_DIAGNOSTIC_INTERVAL: Duration = Duration::from_secs(30);

#[cfg(test)]
// Keep the test scenarios explicit while the production path uses the typed sample.
#[allow(clippy::too_many_arguments)]
pub(crate) fn observe_aria2_connections(
    observation: &mut Aria2ConnectionObservation,
    gid: &str,
    status: &str,
    total: u64,
    completed: u64,
    speed_bytes: f64,
    active_connections: i32,
    effective_connections: i32,
    speed_limited: bool,
    now: Instant,
) -> Option<Aria2RecoveryReason> {
    observe_aria2_connections_with_epoch(
        observation,
        Aria2ConnectionSample {
            gid,
            control_epoch: 0,
            status,
            total,
            completed,
            speed_bytes,
            active_connections,
            effective_connections,
            speed_limited,
            is_torrent: false,
            file_allocation_pending: false,
            now,
        },
    )
}

pub(crate) fn observe_aria2_connections_with_epoch(
    observation: &mut Aria2ConnectionObservation,
    sample: Aria2ConnectionSample<'_>,
) -> Option<Aria2RecoveryReason> {
    let Aria2ConnectionSample {
        gid,
        control_epoch,
        status,
        total,
        completed,
        speed_bytes,
        active_connections,
        effective_connections,
        speed_limited,
        is_torrent,
        file_allocation_pending,
        now,
    } = sample;
    if observation.gid != gid || observation.control_epoch != control_epoch {
        if observation.control_epoch == control_epoch && !observation.gid.is_empty() {
            // Same control epoch with rotated GID (e.g. after connection
            // recovery): preserve recovery cooldown and healthy peak baseline
            // so the replacement GID cannot bypass cooldown or forget what
            // throughput/concurrency the server previously achieved.
            observation.gid = gid.to_string();
            observation.last_completed = completed;
            observation.last_sample_at = Some(now);
            observation.slow_throughput_since = None;
            observation.connection_pool_collapse_since = None;
            observation.no_progress_since = None;
            observation.last_active_connections = None;
            observation.connection_decline_steps = 0;
            observation.healthy_samples_since_recovery = 0;
        } else {
            *observation = Aria2ConnectionObservation {
                gid: gid.to_string(),
                control_epoch,
                last_completed: completed,
                last_sample_at: Some(now),
                ..Default::default()
            };
        }
    }

    // BitTorrent peer discovery is intentionally open-ended. A Torrent can
    // remain active at zero bytes and zero connections while DHT, trackers,
    // or PEX are still converging. Recreating its GID destroys that discovery
    // lifecycle and was the source of the observed thirty-second restart
    // loop. Missing-GID reconciliation remains owned by the poller and is
    // therefore unaffected by this transfer-kind gate.
    if is_torrent || file_allocation_pending {
        observation.started_at.get_or_insert(now);
        observation.slow_throughput_since = None;
        observation.connection_pool_collapse_since = None;
        observation.no_progress_since = None;
        observation.last_active_connections = None;
        observation.connection_decline_steps = 0;
        observation.healthy_speed_samples = 0;
        observation.healthy_samples_since_recovery = 0;
        if is_torrent {
            observation.recovery_attempts = 0;
            observation.last_refreshed_at = None;
        }
        observation.last_completed = completed;
        return None;
    }

    let remaining = total.saturating_sub(completed);
    let mut reason = None;
    let dt_secs = observation
        .last_sample_at
        .map(|previous| now.saturating_duration_since(previous).as_secs_f64())
        .unwrap_or(1.0)
        .clamp(0.0, 5.0);
    observation.last_sample_at = Some(now);
    if status == "active" && total > completed {
        let speed_bytes = speed_bytes.max(0.0);
        // Time-based exponential decay keeps the trigger sensitive to recent
        // healthy throughput regardless of poll tick jitter or skipped ticks.
        let decay = 0.995_f64.powf(dt_secs);
        observation.peak_speed_bytes = (observation.peak_speed_bytes * decay).max(speed_bytes);

        if completed > observation.last_completed {
            observation.no_progress_since = None;
        } else if speed_bytes <= 0.0 {
            let stalled_since = observation.no_progress_since.get_or_insert(now);
            if now.duration_since(*stalled_since) >= ARIA2_ZERO_PROGRESS_RECOVERY_DELAY {
                reason = Some(Aria2RecoveryReason::ZeroProgress);
            }
        } else {
            observation.no_progress_since = None;
        }

        let multi_connection_candidate = effective_connections > 1
            && remaining >= ARIA2_MIN_REMAINING_FOR_CONNECTION_RECOVERY;
        if multi_connection_candidate {
            let observed_active_connections = active_connections.min(effective_connections).max(0);
            // A resumed transfer can report its already-downloaded bytes and
            // full connection pool before Aria2 has produced a non-zero
            // instantaneous speed sample. Keep that pool as the baseline;
            // healthy speed evidence remains a separate requirement below.
            if observed_active_connections > 1 && (completed > 0 || speed_bytes > 0.0) {
                observation.saw_multiple_connections = true;
                if let Some(last_active_connections) = observation.last_active_connections {
                    if observed_active_connections < last_active_connections {
                        observation.connection_decline_steps =
                            observation.connection_decline_steps.saturating_add(1);
                    } else if observed_active_connections > last_active_connections {
                        observation.connection_decline_steps = 0;
                    }
                }
                observation.last_active_connections = Some(observed_active_connections);
                observation.peak_active_connections = observation
                    .peak_active_connections
                    .max(observed_active_connections);
            } else {
                observation.last_active_connections = None;
                observation.connection_decline_steps = 0;
            }
            let healthy_connection_sample = active_connections > 1
                && speed_bytes >= ARIA2_MIN_PEAK_SPEED_FOR_DEGRADED_RECOVERY
                && speed_bytes >= observation.peak_speed_bytes * 0.5;
            if healthy_connection_sample {
                observation.healthy_speed_samples = observation
                    .healthy_speed_samples
                    .saturating_add(1);
            }
            let slow_throughput = !speed_limited
                && observation.saw_multiple_connections
                && observation.healthy_speed_samples >= ARIA2_MIN_HEALTHY_SPEED_SAMPLES
                && observation.peak_speed_bytes
                    >= ARIA2_MIN_PEAK_SPEED_FOR_DEGRADED_RECOVERY
                && speed_bytes > 0.0
                && speed_bytes < observation.peak_speed_bytes * ARIA2_DEGRADED_SPEED_FRACTION;
            let partial_connection_pool_collapse = !speed_limited
                && observation.saw_multiple_connections
                && observation.healthy_speed_samples >= ARIA2_MIN_HEALTHY_SPEED_SAMPLES
                && effective_connections >= 2
                && observation.peak_active_connections.min(effective_connections) >= 2
                && (if observation.peak_active_connections.min(effective_connections) >= 4 {
                    active_connections.min(effective_connections)
                        <= observation
                            .peak_active_connections
                            .min(effective_connections)
                            .saturating_sub(ARIA2_MIN_CONNECTIONS_LOST_FOR_PARTIAL_RECOVERY)
                        && (active_connections.min(effective_connections) as f64)
                            <= (observation.peak_active_connections.min(effective_connections) as f64)
                                * ARIA2_CONNECTION_POOL_DEGRADED_FRACTION
                } else {
                    active_connections.min(effective_connections)
                        < observation.peak_active_connections.min(effective_connections)
                })
                && observation.peak_speed_bytes >= ARIA2_MIN_PEAK_SPEED_FOR_DEGRADED_RECOVERY
                && speed_bytes > 0.0
                // A monotonic loss from the observed healthy pool remains
                // evidence even when instantaneous throughput rebounds.
                && (speed_bytes
                    < observation.peak_speed_bytes * ARIA2_CONNECTION_POOL_DEGRADED_SPEED_FRACTION
                    || observation.connection_decline_steps
                        >= ARIA2_MIN_CONNECTION_DECLINE_STEPS_FOR_PARTIAL_RECOVERY);
            let min_pool_collapse_remaining =
                ((effective_connections.max(1) as u64).saturating_mul(2 * 1024 * 1024))
                    .min(8 * 1024 * 1024);
            let connection_pool_collapse = !speed_limited
                && remaining >= min_pool_collapse_remaining
                && observation.saw_multiple_connections
                && observation.healthy_speed_samples >= ARIA2_MIN_HEALTHY_SPEED_SAMPLES
                && (active_connections <= 1 || partial_connection_pool_collapse);
            if observation.recovery_attempts > 0 {
                if !speed_limited
                    && healthy_connection_sample
                    && !slow_throughput
                    && !connection_pool_collapse
                {
                    observation.healthy_samples_since_recovery = observation
                        .healthy_samples_since_recovery
                        .saturating_add(1);
                    if observation.healthy_samples_since_recovery
                        >= ARIA2_MIN_HEALTHY_SPEED_SAMPLES
                    {
                        observation.recovery_attempts = 0;
                        observation.healthy_samples_since_recovery = 0;
                    }
                } else {
                    observation.healthy_samples_since_recovery = 0;
                }
            }
            if slow_throughput {
                let since = observation.slow_throughput_since.get_or_insert(now);
                if reason.is_none() && now.duration_since(*since) >= ARIA2_CONNECTION_RECOVERY_DELAY
                {
                    reason = Some(Aria2RecoveryReason::SlowThroughput);
                }
            } else {
                observation.slow_throughput_since = None;
            }
            if connection_pool_collapse {
                let since = observation.connection_pool_collapse_since.get_or_insert(now);
                if reason.is_none()
                    && now.duration_since(*since) >= ARIA2_CONNECTION_POOL_RECOVERY_DELAY
                {
                    reason = Some(Aria2RecoveryReason::ConnectionPoolCollapse);
                }
            } else {
                observation.connection_pool_collapse_since = None;
            }
        } else {
            observation.slow_throughput_since = None;
            observation.connection_pool_collapse_since = None;
            observation.last_active_connections = None;
            observation.connection_decline_steps = 0;
        }
    } else {
        observation.slow_throughput_since = None;
        observation.connection_pool_collapse_since = None;
        observation.no_progress_since = None;
        observation.last_active_connections = None;
        observation.connection_decline_steps = 0;
    }

    observation.last_completed = completed;

    let recovery_allowed = observation.last_refreshed_at.is_none_or(|last| {
        now.duration_since(last) >= ARIA2_CONNECTION_RECOVERY_COOLDOWN
    }) && observation.recovery_attempts < ARIA2_MAX_CONSECUTIVE_RECOVERY_ATTEMPTS;
    if !recovery_allowed {
        return None;
    }

    if let Some(reason) = reason {
        observation.last_refreshed_at = Some(now);
        observation.recovery_attempts = observation.recovery_attempts.saturating_add(1);
        observation.healthy_samples_since_recovery = 0;
        if reason == Aria2RecoveryReason::ConnectionPoolCollapse {
            // Require a new downward sequence after a refresh rather than
            // repeatedly treating the same historical decline as fresh.
            observation.connection_decline_steps = 0;
        }
        // Start a fresh observation window after every attempt. This permits
        // bounded repeated healing while preventing a refresh loop every poll
        // tick or indefinitely repeating against a host-side connection cap.
        match reason {
            Aria2RecoveryReason::ZeroProgress => observation.no_progress_since = Some(now),
            Aria2RecoveryReason::SlowThroughput => observation.slow_throughput_since = Some(now),
            Aria2RecoveryReason::ConnectionPoolCollapse => {
                observation.connection_pool_collapse_since = Some(now)
            }
        }
        Some(reason)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slow_throughput_window_does_not_bleed_into_connection_pool_collapse() {
        let mut observation = Aria2ConnectionObservation::default();
        let total = 200 * 1024 * 1024;
        let t0 = Instant::now();

        // Warm up with healthy multi-connection samples (8 connections @ 10 MB/s).
        for step in 0..4u64 {
            let reason = observe_aria2_connections(
                &mut observation,
                "gid-iso",
                "active",
                total,
                (step + 1) * 10 * 1024 * 1024,
                10.0 * 1024.0 * 1024.0,
                8,
                8,
                false,
                t0 + Duration::from_secs(step),
            );
            assert_eq!(reason, None);
        }

        // Run 25 seconds of slow throughput while all 8 connections stay alive.
        let slow_start = t0 + Duration::from_secs(4);
        for offset in 0..=25u64 {
            let reason = observe_aria2_connections(
                &mut observation,
                "gid-iso",
                "active",
                total,
                40 * 1024 * 1024 + (offset + 1) * 512 * 1024,
                512.0 * 1024.0,
                8,
                8,
                false,
                slow_start + Duration::from_secs(offset),
            );
            assert_eq!(reason, None);
        }

        // At +26s, connections suddenly dip to 1 for a single poll tick.
        // Because connection_pool_collapse_since is tracked independently of
        // slow_throughput_since, this first collapsed tick must NOT trigger
        // ConnectionPoolCollapse prematurely.
        let collapse_start = slow_start + Duration::from_secs(26);
        let first_collapse_tick = observe_aria2_connections(
            &mut observation,
            "gid-iso",
            "active",
            total,
            60 * 1024 * 1024,
            512.0 * 1024.0,
            1,
            8,
            false,
            collapse_start,
        );
        assert_eq!(first_collapse_tick, None);
        assert_eq!(observation.connection_pool_collapse_since, Some(collapse_start));

        // Once slow_throughput reaches its own 30s delay, SlowThroughput fires
        // (while connection_pool_collapse has only been active for 4s < 20s).
        let at_30s = observe_aria2_connections(
            &mut observation,
            "gid-iso",
            "active",
            total,
            62 * 1024 * 1024,
            512.0 * 1024.0,
            1,
            8,
            false,
            slow_start + ARIA2_CONNECTION_RECOVERY_DELAY,
        );
        assert_eq!(at_30s, Some(Aria2RecoveryReason::SlowThroughput));
    }

    #[test]
    fn gid_rotation_preserves_cooldown_and_healthy_peak_baseline() {
        let mut observation = Aria2ConnectionObservation::default();
        let total = 200 * 1024 * 1024;
        let t0 = Instant::now();

        for step in 0..4u64 {
            assert_eq!(
                observe_aria2_connections(
                    &mut observation,
                    "gid-1",
                    "active",
                    total,
                    (step + 1) * 10 * 1024 * 1024,
                    10.0 * 1024.0 * 1024.0,
                    8,
                    8,
                    false,
                    t0 + Duration::from_secs(step),
                ),
                None
            );
        }

        // Collapse to 1 connection until recovery fires on gid-1.
        let collapse_start = t0 + Duration::from_secs(4);
        assert_eq!(
            observe_aria2_connections(
                &mut observation,
                "gid-1",
                "active",
                total,
                41 * 1024 * 1024,
                1.0 * 1024.0 * 1024.0,
                1,
                8,
                false,
                collapse_start,
            ),
            None
        );
        let first_recovery_time = collapse_start + ARIA2_CONNECTION_POOL_RECOVERY_DELAY;
        assert_eq!(
            observe_aria2_connections(
                &mut observation,
                "gid-1",
                "active",
                total,
                60 * 1024 * 1024,
                1.0 * 1024.0 * 1024.0,
                1,
                8,
                false,
                first_recovery_time,
            ),
            Some(Aria2RecoveryReason::ConnectionPoolCollapse)
        );

        // Rotate GID as refresh_aria2_connections does: cooldown and healthy
        // baseline must survive so recovery neither storms inside cooldown nor
        // forgets that this server previously supported 8 connections @ 10 MB/s.
        let after_rotate = first_recovery_time + Duration::from_secs(5);
        assert_eq!(
            observe_aria2_connections(
                &mut observation,
                "gid-2",
                "active",
                total,
                61 * 1024 * 1024,
                1.0 * 1024.0 * 1024.0,
                1,
                8,
                false,
                after_rotate,
            ),
            None
        );
        assert_eq!(observation.last_refreshed_at, Some(first_recovery_time));
        assert!(observation.saw_multiple_connections);
        assert_eq!(observation.peak_active_connections, 8);
        assert!(observation.peak_speed_bytes >= 8.0 * 1024.0 * 1024.0);
        // Inside cooldown even after another collapse delay, must not fire yet.
        assert_eq!(
            observe_aria2_connections(
                &mut observation,
                "gid-2",
                "active",
                total,
                65 * 1024 * 1024,
                1.0 * 1024.0 * 1024.0,
                1,
                8,
                false,
                first_recovery_time + ARIA2_CONNECTION_RECOVERY_COOLDOWN - Duration::from_secs(1),
            ),
            None
        );
    }
}
