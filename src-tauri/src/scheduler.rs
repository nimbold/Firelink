use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tauri::{Emitter, Manager};

fn minute_of_day(value: &str) -> Option<u32> {
    let bytes = value.as_bytes();
    if bytes.len() != 5
        || bytes[2] != b':'
        || !bytes[0].is_ascii_digit()
        || !bytes[1].is_ascii_digit()
        || !bytes[3].is_ascii_digit()
        || !bytes[4].is_ascii_digit()
    {
        return None;
    }
    let hour = u32::from(bytes[0] - b'0') * 10 + u32::from(bytes[1] - b'0');
    let minute = u32::from(bytes[3] - b'0') * 10 + u32::from(bytes[4] - b'0');
    (hour < 24 && minute < 60).then_some(hour * 60 + minute)
}

fn newly_allowed_on_same_day(
    previous: Option<(jiff::civil::Date, bool)>,
    today: jiff::civil::Date,
    allowed_today: bool,
) -> bool {
    previous == Some((today, false)) && allowed_today
}

fn should_suppress_overnight_start(
    in_overnight_window: bool,
    previous_day_allowed: bool,
    previous_start_key: &str,
    last_start_key: &str,
    just_enabled: bool,
    start_time_changed: bool,
    stop_time_changed: bool,
    stop_time_just_enabled: bool,
    became_allowed_yesterday: bool,
) -> bool {
    in_overnight_window
        && previous_day_allowed
        && !previous_start_key.is_empty()
        && last_start_key != previous_start_key
        && (just_enabled
            || start_time_changed
            || stop_time_changed
            || stop_time_just_enabled
            || became_allowed_yesterday)
}

fn is_stale_unacked_triggered_start(
    persisted_triggered_start_key: &str,
    start_key: &str,
    previous_start_key: &str,
    in_overnight_window: bool,
    stop_due: bool,
    active_snapshot_has_pending_stop: bool,
) -> bool {
    !persisted_triggered_start_key.is_empty()
        && persisted_triggered_start_key != start_key
        && !(in_overnight_window && persisted_triggered_start_key == previous_start_key)
        && !stop_due
        && !active_snapshot_has_pending_stop
}

fn stop_is_due(
    stop_time_enabled: bool,
    stop_minute: Option<u32>,
    current_minute: u32,
    last_start_key: &str,
    triggered_start_key: &str,
    start_key: &str,
    last_stop_key: &str,
    stop_key: &str,
) -> bool {
    stop_time_enabled
        && stop_minute.is_some_and(|stop| current_minute >= stop)
        && (last_start_key == start_key || triggered_start_key == start_key)
        && last_stop_key != stop_key
}

struct OvernightStopCheck<'a> {
    stop_time_enabled: bool,
    start_minute: Option<u32>,
    stop_minute: Option<u32>,
    current_minute: u32,
    previous_day_allowed: bool,
    last_start_key: &'a str,
    triggered_start_key: &'a str,
    previous_start_key: &'a str,
    last_stop_key: &'a str,
    stop_key: &'a str,
}

fn overnight_stop_is_due(check: OvernightStopCheck<'_>) -> bool {
    let OvernightStopCheck {
        stop_time_enabled,
        start_minute,
        stop_minute,
        current_minute,
        previous_day_allowed,
        last_start_key,
        triggered_start_key,
        previous_start_key,
        last_stop_key,
        stop_key,
    } = check;
    stop_time_enabled
        && previous_day_allowed
        && start_minute.zip(stop_minute).is_some_and(|(start, stop)| {
            stop < start && current_minute >= stop && current_minute < start
        })
        && (last_start_key == previous_start_key || triggered_start_key == previous_start_key)
        && last_stop_key != stop_key
}

pub(crate) fn scheduler_run_snapshot_from_fields(
    start_key: &str,
    start_time: &str,
    stop_time_enabled: bool,
    stop_time: &str,
    selected_queue_ids: Vec<String>,
) -> crate::ipc::SchedulerRunSnapshot {
    let stop = if stop_time_enabled {
        let start_minute = minute_of_day(start_time);
        let stop_minute = minute_of_day(stop_time);
        start_minute.zip(stop_minute).and_then(|(start, stop)| {
            let stripped = start_key.strip_suffix("-start")?;
            let (date_str, has_time_tag) = match stripped.split_once('@') {
                Some((date_part, _)) => (date_part, true),
                None => (stripped, false),
            };
            let date = date_str.parse::<jiff::civil::Date>().ok()?;
            let stop_date = if stop < start { date.tomorrow().ok()? } else { date };
            let stop_key = if has_time_tag {
                format!("{stop_date}@{stop_time}-stop")
            } else {
                format!("{stop_date}-stop")
            };
            Some((stop_key, stop))
        })
    } else {
        None
    };

    crate::ipc::SchedulerRunSnapshot {
        start_key: start_key.to_string(),
        stop_key: stop.as_ref().map(|(key, _)| key.clone()),
        stop_minute: stop.map(|(_, minute)| minute),
        queue_ids: Some(selected_queue_ids),
    }
}

pub(crate) fn scheduler_run_snapshot(
    start_key: &str,
    scheduler: &crate::ipc::SchedulerSettings,
) -> crate::ipc::SchedulerRunSnapshot {
    scheduler_run_snapshot_from_fields(
        start_key,
        &scheduler.start_time,
        scheduler.stop_time_enabled,
        &scheduler.stop_time,
        scheduler.selected_queue_ids.clone(),
    )
}

fn parse_scheduler_key_date(key: &str, suffix: &str) -> Option<jiff::civil::Date> {
    let stripped = key.strip_suffix(suffix)?;
    let date_part = stripped.split('@').next().unwrap_or(stripped);
    date_part.parse::<jiff::civil::Date>().ok()
}

fn snapshot_stop_is_due(
    snapshot: &crate::ipc::SchedulerRunSnapshot,
    current_stop_key: &str,
    current_minute: u32,
    last_stop_key: &str,
) -> bool {
    snapshot
        .stop_key
        .as_deref()
        .zip(snapshot.stop_minute)
        .is_some_and(|(stop_key, stop_minute)| {
            let scheduled_date = parse_scheduler_key_date(stop_key, "-stop");
            let current_date = parse_scheduler_key_date(current_stop_key, "-stop");
            scheduled_date
                .zip(current_date)
                .is_some_and(|(scheduled, current)| {
                    (scheduled < current || (scheduled == current && current_minute >= stop_minute))
                        && last_stop_key != stop_key
                })
        })
}

fn active_snapshot_stop_is_due(
    snapshot: &crate::ipc::SchedulerRunSnapshot,
    current_stop_key: &str,
    current_minute: u32,
    last_stop_key: &str,
) -> bool {
    snapshot_stop_is_due(snapshot, current_stop_key, current_minute, last_stop_key)
}

fn active_snapshot_stop_is_pending(
    snapshot: &crate::ipc::SchedulerRunSnapshot,
    last_stop_key: &str,
) -> bool {
    snapshot
        .stop_key
        .as_deref()
        .is_some_and(|stop_key| last_stop_key != stop_key)
}

fn prior_snapshot_stop_is_pending(
    snapshot: &crate::ipc::SchedulerRunSnapshot,
    start_key: &str,
    last_stop_key: &str,
) -> bool {
    snapshot.start_key != start_key && active_snapshot_stop_is_pending(snapshot, last_stop_key)
}

fn eligible_start_key(
    start_due: bool,
    stop_due: bool,
    active_stop_pending: bool,
    start_key: &str,
) -> Option<String> {
    (start_due && !stop_due && !active_stop_pending).then(|| start_key.to_string())
}

fn snapshot_belongs_to_active_scheduler_run(
    snapshot: &crate::ipc::SchedulerRunSnapshot,
    last_start_key: &str,
    persisted_triggered_start_key: &str,
    triggered_start_key: &str,
) -> bool {
    snapshot.start_key == last_start_key
        || snapshot.start_key == persisted_triggered_start_key
        || snapshot.start_key == triggered_start_key
}

#[derive(Debug, PartialEq, Eq)]
enum SchedulerAction {
    Stop { key: String, run_key: String },
    Start(String),
}

fn next_scheduler_action(
    due_stop: Option<(String, String)>,
    due_start_key: Option<String>,
) -> Option<SchedulerAction> {
    due_stop
        .map(|(key, run_key)| SchedulerAction::Stop { key, run_key })
        .or_else(|| due_start_key.map(SchedulerAction::Start))
}

pub(crate) fn scheduler_trigger_matches_state(
    state: &serde_json::Map<String, serde_json::Value>,
    action: &str,
    key: &str,
    run_key: &str,
) -> bool {
    match action {
        "start" => {
            key == run_key
                && state
                    .get("schedulerTriggeredStartKey")
                    .and_then(serde_json::Value::as_str)
                    == Some(run_key)
        }
        "stop" => {
            let snapshot = state
                .get("schedulerActiveRunSnapshot")
                .and_then(serde_json::Value::as_object);
            if let Some(snapshot) = snapshot {
                snapshot.get("startKey").and_then(serde_json::Value::as_str) == Some(run_key)
                    && snapshot.get("stopKey").and_then(serde_json::Value::as_str) == Some(key)
            } else {
                state
                    .get("schedulerLastStartKey")
                    .and_then(serde_json::Value::as_str)
                    == Some(run_key)
                    && state
                        .get("schedulerLastStopKey")
                        .and_then(serde_json::Value::as_str)
                        != Some(key)
            }
        }
        _ => false,
    }
}

fn persist_scheduler_start_trigger(
    app_handle: &tauri::AppHandle,
    settings_cache: &Arc<RwLock<Option<crate::ipc::PersistedSettings>>>,
    key: &str,
    scheduler: &crate::ipc::SchedulerSettings,
) -> Result<(), String> {
    let snapshot = scheduler_run_snapshot(key, scheduler);
    crate::settings::update_settings_state(app_handle, |state| {
        state.insert(
            "schedulerTriggeredStartKey".to_string(),
            serde_json::json!(key),
        );
        state.insert(
            "schedulerActiveRunSnapshot".to_string(),
            serde_json::json!(&snapshot),
        );
    })?;

    let mut settings = settings_cache
        .write()
        .map_err(|_| "scheduler settings cache is unavailable".to_string())?;
    let settings = settings
        .as_mut()
        .ok_or_else(|| "scheduler settings are not loaded".to_string())?;
    settings.scheduler_triggered_start_key = Some(key.to_string());
    settings.scheduler_active_run_snapshot = Some(snapshot);
    Ok(())
}

fn persist_scheduler_suppressed_start_key(
    app_handle: &tauri::AppHandle,
    settings_cache: &Arc<RwLock<Option<crate::ipc::PersistedSettings>>>,
    key: Option<&str>,
) {
    if let Err(error) = crate::settings::update_settings_state(app_handle, |state| {
        if let Some(key) = key {
            state.insert(
                "schedulerSuppressedStartKey".to_string(),
                serde_json::json!(key),
            );
        } else {
            state.remove("schedulerSuppressedStartKey");
        }
    }) {
        log::warn!("Failed to persist scheduler suppressed start key: {error}");
        return;
    }
    if let Ok(mut settings) = settings_cache.write() {
        if let Some(settings) = settings.as_mut() {
            settings.scheduler_suppressed_start_key = key.map(ToString::to_string);
        }
    }
}

fn clear_stale_persisted_triggered_start_key(
    app_handle: &tauri::AppHandle,
    settings_cache: &Arc<RwLock<Option<crate::ipc::PersistedSettings>>>,
    expected_key: &str,
) {
    if let Err(error) = crate::settings::update_settings_state(app_handle, |state| {
        if state
            .get("schedulerTriggeredStartKey")
            .and_then(serde_json::Value::as_str)
            == Some(expected_key)
        {
            state.insert(
                "schedulerTriggeredStartKey".to_string(),
                serde_json::json!(""),
            );
        }
    }) {
        log::warn!("Failed to clear stale scheduler triggered start key: {error}");
        return;
    }
    if let Ok(mut settings) = settings_cache.write() {
        if let Some(settings) = settings.as_mut() {
            if settings.scheduler_triggered_start_key.as_deref() == Some(expected_key) {
                settings.scheduler_triggered_start_key = None;
            }
        }
    }
    let _ = app_handle.emit(
        "schedule-trigger-cleared",
        serde_json::json!({ "runKey": expected_key }),
    );
}

pub fn spawn_scheduler(
    app_handle: tauri::AppHandle,
    settings_cache: Arc<RwLock<Option<crate::ipc::PersistedSettings>>>,
) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut last_emit: HashMap<&'static str, std::time::Instant> = HashMap::new();
        let mut last_stop_emitted_key: Option<String> = None;
        // Renderer acknowledgement remains the durable completion record, but
        // a native dispatch marker also survives a closed/unmounted webview so
        // an overnight stop does not become permanently ineligible. The
        // process-local start key also covers the same-loop event/stop check.
        let mut triggered_start_key = String::new();
        let mut was_enabled: Option<bool> = None;
        let mut last_start_time = String::new();
        let mut last_stop_time = String::new();
        let mut last_stop_time_enabled: Option<bool> = None;
        let mut last_day_eligibility = None;
        let mut last_previous_day_eligibility = None;
        let mut suppressed_start_key: Option<String> = None;
        let mut trigger_sequence: u64 = 0;
        let mut active_start_sequence: Option<(String, u64)> = None;
        loop {
            interval.tick().await;
            if app_handle
                .try_state::<crate::Aria2DaemonGuard>()
                .is_some_and(|guard| guard.is_shutting_down())
            {
                continue;
            }

            let settings = settings_cache.read().ok().and_then(|settings| {
                settings.as_ref().map(|settings| {
                    (
                        settings.scheduler.clone(),
                        settings.scheduler_last_start_key.clone(),
                        settings
                            .scheduler_triggered_start_key
                            .clone()
                            .unwrap_or_default(),
                        settings.scheduler_last_stop_key.clone(),
                        settings.scheduler_active_run_snapshot.clone(),
                        settings.scheduler_suppressed_start_key.clone(),
                    )
                })
            });
            if let Some((
                scheduler,
                scheduler_last_start_key,
                persisted_triggered_start_key,
                scheduler_last_stop_key,
                scheduler_active_run_snapshot,
                persisted_suppressed_start_key,
            )) = settings
            {
                if !scheduler.enabled {
                    was_enabled = Some(false);
                    last_stop_time.clear();
                    last_stop_time_enabled = None;
                    last_day_eligibility = None;
                    last_previous_day_eligibility = None;
                    suppressed_start_key = None;
                    active_start_sequence = None;
                    triggered_start_key.clear();
                    last_stop_emitted_key = None;
                    continue;
                }
                if last_stop_emitted_key.as_deref() == Some(scheduler_last_stop_key.as_str()) {
                    last_stop_emitted_key = None;
                }

                if suppressed_start_key.is_none() {
                    if let Some(persisted) = persisted_suppressed_start_key
                        .as_deref()
                        .filter(|value| !value.is_empty())
                    {
                        suppressed_start_key = Some(persisted.to_string());
                    }
                }

                let now = jiff::ZonedDateTime::now();
                let current_minute = u32::from(now.hour() as u8) * 60 + u32::from(now.minute() as u8);
                let current_day = u32::from(now.weekday().to_sunday_zero_offset() as u8);

                let allowed_today =
                    scheduler.everyday || scheduler.selected_days.contains(&current_day);
                let date_key = now.date().to_string();
                let start_key = format!("{date_key}@{}-start", scheduler.start_time);
                let stop_key = format!("{date_key}@{}-stop", scheduler.stop_time);
                let start_minute = minute_of_day(&scheduler.start_time);
                let stop_minute = minute_of_day(&scheduler.stop_time);
                let just_enabled = was_enabled == Some(false);
                let start_time_changed =
                    !last_start_time.is_empty() && last_start_time != scheduler.start_time;
                let stop_time_changed =
                    !last_stop_time.is_empty() && last_stop_time != scheduler.stop_time;
                let stop_time_just_enabled =
                    last_stop_time_enabled == Some(false) && scheduler.stop_time_enabled;
                let stop_time_just_disabled =
                    last_stop_time_enabled == Some(true) && !scheduler.stop_time_enabled;
                let became_allowed_today =
                    newly_allowed_on_same_day(last_day_eligibility, now.date(), allowed_today);
                let previous_suppressed = suppressed_start_key.clone();
                if (just_enabled
                    || start_time_changed
                    || stop_time_changed
                    || stop_time_just_disabled
                    || became_allowed_today)
                    && allowed_today
                    && start_minute.is_some_and(|start| current_minute > start)
                    && scheduler_last_start_key != start_key
                {
                    suppressed_start_key = Some(start_key.clone());
                }
                was_enabled = Some(true);
                last_day_eligibility = Some((now.date(), allowed_today));
                last_start_time = scheduler.start_time.clone();
                last_stop_time = scheduler.stop_time.clone();
                last_stop_time_enabled = Some(scheduler.stop_time_enabled);
                if scheduler_last_start_key == start_key
                    && suppressed_start_key.as_deref() == Some(start_key.as_str())
                {
                    suppressed_start_key = None;
                }
                let overnight = start_minute
                    .zip(stop_minute)
                    .is_some_and(|(start, stop)| stop < start);
                let before_stop = !scheduler.stop_time_enabled
                    || stop_minute.is_some_and(|stop| current_minute < stop);

                let same_day_stop_due = allowed_today
                    && !overnight
                    && stop_is_due(
                        scheduler.stop_time_enabled,
                        stop_minute,
                        current_minute,
                        &scheduler_last_start_key,
                        if triggered_start_key == start_key {
                            start_key.as_str()
                        } else if persisted_triggered_start_key == start_key {
                            start_key.as_str()
                        } else {
                            ""
                        },
                        &start_key,
                        &scheduler_last_stop_key,
                        &stop_key,
                    );
                let previous_day = now.date().yesterday().ok();
                let previous_day_allowed = previous_day.is_some_and(|day| {
                    scheduler.everyday
                        || scheduler
                            .selected_days
                            .contains(&u32::from(day.weekday().to_sunday_zero_offset() as u8))
                });
                let previous_start_key = previous_day
                    .map(|day| format!("{day}@{}-start", scheduler.start_time))
                    .unwrap_or_default();
                let overnight_stop_due = overnight_stop_is_due(OvernightStopCheck {
                    stop_time_enabled: scheduler.stop_time_enabled,
                    start_minute,
                    stop_minute,
                    current_minute,
                    previous_day_allowed,
                    last_start_key: &scheduler_last_start_key,
                    triggered_start_key: if triggered_start_key == previous_start_key {
                        previous_start_key.as_str()
                    } else if persisted_triggered_start_key == previous_start_key {
                        previous_start_key.as_str()
                    } else {
                        ""
                    },
                    previous_start_key: &previous_start_key,
                    last_stop_key: &scheduler_last_stop_key,
                    stop_key: &stop_key,
                });

                let active_snapshot = scheduler_active_run_snapshot.as_ref().filter(|snapshot| {
                    snapshot_belongs_to_active_scheduler_run(
                        snapshot,
                        &scheduler_last_start_key,
                        &persisted_triggered_start_key,
                        &triggered_start_key,
                    )
                });
                let snapshot_stop_due = active_snapshot.is_some_and(|snapshot| {
                    active_snapshot_stop_is_due(
                        snapshot,
                        &stop_key,
                        current_minute,
                        &scheduler_last_stop_key,
                    )
                });
                let stop_due = if active_snapshot.is_some() {
                    snapshot_stop_due
                } else {
                    same_day_stop_due || overnight_stop_due
                };

                let due_stop_key = (stop_due
                    && last_emit
                        .get("stop")
                        .is_none_or(|instant| instant.elapsed() >= Duration::from_secs(5)))
                .then(|| {
                    active_snapshot
                        .and_then(|snapshot| snapshot.stop_key.clone())
                        .unwrap_or_else(|| stop_key.clone())
                });
                let due_stop = due_stop_key.map(|key| {
                    let run_key = active_snapshot
                        .map(|snapshot| snapshot.start_key.clone())
                        .unwrap_or_else(|| {
                            if overnight_stop_due {
                                previous_start_key.clone()
                            } else {
                                start_key.clone()
                            }
                        });
                    (key, run_key)
                });
                let in_overnight_window = scheduler.stop_time_enabled && overnight
                    && stop_minute.is_some_and(|stop| current_minute < stop);
                let became_allowed_yesterday = newly_allowed_on_same_day(
                    last_previous_day_eligibility,
                    now.date(),
                    previous_day_allowed,
                );
                last_previous_day_eligibility = Some((now.date(), previous_day_allowed));
                if should_suppress_overnight_start(
                    in_overnight_window,
                    previous_day_allowed,
                    &previous_start_key,
                    &scheduler_last_start_key,
                    just_enabled,
                    start_time_changed,
                    stop_time_changed,
                    stop_time_just_enabled,
                    became_allowed_yesterday,
                ) {
                    suppressed_start_key = Some(previous_start_key.clone());
                }
                if suppressed_start_key != previous_suppressed
                    && suppressed_start_key != persisted_suppressed_start_key
                {
                    persist_scheduler_suppressed_start_key(
                        &app_handle,
                        &settings_cache,
                        suppressed_start_key.as_deref(),
                    );
                }
                let active_snapshot_has_pending_stop = active_snapshot.is_some_and(|snapshot| {
                    active_snapshot_stop_is_pending(snapshot, &scheduler_last_stop_key)
                });
                if is_stale_unacked_triggered_start(
                    &persisted_triggered_start_key,
                    &start_key,
                    &previous_start_key,
                    in_overnight_window,
                    stop_due,
                    active_snapshot_has_pending_stop,
                ) {
                    clear_stale_persisted_triggered_start_key(
                        &app_handle,
                        &settings_cache,
                        &persisted_triggered_start_key,
                    );
                    if triggered_start_key == persisted_triggered_start_key {
                        triggered_start_key.clear();
                    }
                }
                let overnight_wake_start_due = in_overnight_window
                    && previous_day_allowed
                    && !previous_start_key.is_empty()
                    && scheduler_last_start_key != previous_start_key
                    && suppressed_start_key.as_deref() != Some(previous_start_key.as_str())
                    && last_emit
                        .get("start")
                        .is_none_or(|instant| instant.elapsed() >= Duration::from_secs(5));
                let today_start_due = allowed_today
                    && start_minute.is_some_and(|start| current_minute >= start)
                    && (overnight || before_stop)
                    && scheduler_last_start_key != start_key
                    && suppressed_start_key.as_deref() != Some(start_key.as_str())
                    && last_emit
                        .get("start")
                        .is_none_or(|instant| instant.elapsed() >= Duration::from_secs(5));
                let (start_due, candidate_start_key) = if today_start_due {
                    (true, start_key.as_str())
                } else if overnight_wake_start_due {
                    (true, previous_start_key.as_str())
                } else {
                    (false, start_key.as_str())
                };
                let active_stop_pending = active_snapshot.is_some_and(|snapshot| {
                    prior_snapshot_stop_is_pending(snapshot, candidate_start_key, &scheduler_last_stop_key)
                });
                let due_start_key =
                    eligible_start_key(start_due, stop_due, active_stop_pending, candidate_start_key);

                match next_scheduler_action(due_stop, due_start_key) {
                    Some(SchedulerAction::Stop { key, run_key }) => {
                        let retrying_unacked = last_stop_emitted_key.as_deref() == Some(key.as_str())
                            && last_emit.contains_key("stop");
                        if retrying_unacked {
                            let hidden = app_handle
                                .get_webview_window("main")
                                .is_some_and(|w| matches!(w.is_visible(), Ok(false)) || matches!(w.is_minimized(), Ok(true)));
                            if hidden {
                                crate::restore_main_window(&app_handle);
                            }
                        }
                        if app_handle
                            .emit(
                                "schedule-trigger",
                                serde_json::json!({
                                    "action": "stop",
                                    "key": key,
                                    "runKey": run_key,
                                    "queueIds": active_snapshot.and_then(|snapshot| snapshot.queue_ids.as_ref())
                                }),
                            )
                            .is_ok()
                        {
                            last_stop_emitted_key = Some(key);
                            last_emit.insert("stop", std::time::Instant::now());
                        }
                    }
                    Some(SchedulerAction::Start(key)) => {
                        let retrying_unacked = triggered_start_key == key && last_emit.contains_key("start");
                        if retrying_unacked {
                            let hidden = app_handle
                                .get_webview_window("main")
                                .is_some_and(|w| matches!(w.is_visible(), Ok(false)) || matches!(w.is_minimized(), Ok(true)));
                            if hidden {
                                crate::restore_main_window(&app_handle);
                            }
                        }
                        if (persisted_triggered_start_key != key && triggered_start_key != key)
                            || scheduler_active_run_snapshot
                                .as_ref()
                                .is_none_or(|snapshot| snapshot.start_key != key)
                        {
                            // Record dispatch intent only after the previous
                            // run's captured stop has been acknowledged. This
                            // keeps its snapshot available until stop succeeds.
                            if let Err(error) = persist_scheduler_start_trigger(
                                &app_handle,
                                &settings_cache,
                                &key,
                                &scheduler,
                            ) {
                                log::warn!("Failed to persist scheduler start trigger: {error}");
                                continue;
                            }
                        }
                        let queue_ids = active_snapshot
                            .filter(|snapshot| snapshot.start_key == key)
                            .and_then(|snapshot| snapshot.queue_ids.as_ref())
                            .unwrap_or(&scheduler.selected_queue_ids);
                        let sequence = match &active_start_sequence {
                            Some((active_key, seq)) if active_key == &key => *seq,
                            _ => {
                                trigger_sequence = trigger_sequence.saturating_add(1);
                                active_start_sequence = Some((key.clone(), trigger_sequence));
                                trigger_sequence
                            }
                        };
                        if app_handle
                            .emit(
                                "schedule-trigger",
                                serde_json::json!({
                                    "action": "start",
                                    "key": key,
                                    "runKey": key,
                                    "queueIds": queue_ids,
                                    "sequence": sequence
                                }),
                            )
                            .is_ok()
                        {
                            triggered_start_key = key;
                            last_emit.insert("start", std::time::Instant::now());
                        }
                    }
                    None => {}
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{
        active_snapshot_stop_is_due, active_snapshot_stop_is_pending, eligible_start_key,
        is_stale_unacked_triggered_start, minute_of_day, newly_allowed_on_same_day,
        next_scheduler_action, overnight_stop_is_due, prior_snapshot_stop_is_pending,
        scheduler_run_snapshot, scheduler_trigger_matches_state, should_suppress_overnight_start,
        snapshot_belongs_to_active_scheduler_run, snapshot_stop_is_due, stop_is_due,
        OvernightStopCheck, SchedulerAction,
    };
    use crate::ipc::{PostQueueAction, SchedulerSettings};

    fn scheduler_settings(
        start_time: &str,
        stop_enabled: bool,
        stop_time: &str,
    ) -> SchedulerSettings {
        SchedulerSettings {
            enabled: true,
            start_time: start_time.to_string(),
            stop_time_enabled: stop_enabled,
            stop_time: stop_time.to_string(),
            everyday: false,
            selected_days: vec![1],
            selected_queue_ids: Vec::new(),
            post_queue_action: PostQueueAction::None,
        }
    }

    #[test]
    fn a_new_allowed_day_after_wake_is_not_a_schedule_edit() {
        let sunday = "2026-12-13".parse::<jiff::civil::Date>().unwrap();
        let monday = sunday.tomorrow().unwrap();
        assert!(!newly_allowed_on_same_day(Some((sunday, false)), monday, true));
        assert!(newly_allowed_on_same_day(Some((monday, false)), monday, true));
    }

    #[test]
    fn parses_valid_scheduler_times() {
        assert_eq!(minute_of_day("00:00"), Some(0));
        assert_eq!(minute_of_day("23:59"), Some(1439));
        assert_eq!(minute_of_day("06:30"), Some(390));
    }

    #[test]
    fn rejects_invalid_scheduler_times() {
        assert_eq!(minute_of_day("24:00"), None);
        assert_eq!(minute_of_day("12:60"), None);
        assert_eq!(minute_of_day("1:02"), None);
        assert_eq!(minute_of_day("01:2"), None);
        assert_eq!(minute_of_day(" 01:02"), None);
        assert_eq!(minute_of_day("01:02 "), None);
        assert_eq!(minute_of_day("bad"), None);
    }

    #[test]
    fn run_snapshot_retains_selected_queues_and_reads_older_settings() {
        let mut settings = scheduler_settings("22:00", true, "06:00");
        settings.selected_queue_ids = vec!["queue-a".into()];
        let snapshot = scheduler_run_snapshot("2026-06-22-start", &settings);
        let mut persisted = serde_json::to_value(snapshot).unwrap();
        assert_eq!(persisted["queueIds"], serde_json::json!(["queue-a"]));
        persisted.as_object_mut().unwrap().remove("queueIds");
        let legacy: crate::ipc::SchedulerRunSnapshot = serde_json::from_value(persisted).unwrap();
        assert!(legacy.queue_ids.is_none());
    }

    #[test]
    fn snapshots_overnight_stop_boundary_for_started_run() {
        let snapshot = scheduler_run_snapshot(
            "2026-06-22-start",
            &scheduler_settings("22:00", true, "06:00"),
        );

        assert_eq!(snapshot.start_key, "2026-06-22-start");
        assert_eq!(snapshot.stop_key.as_deref(), Some("2026-06-23-stop"));
        assert_eq!(snapshot.stop_minute, Some(360));
        // Later edits to weekdays or start/stop settings cannot change this
        // already-started run's stop boundary.
        assert!(snapshot_stop_is_due(&snapshot, "2026-06-23-stop", 420, ""));
        assert!(!snapshot_stop_is_due(&snapshot, "2026-06-23-stop", 359, ""));
        assert!(!snapshot_stop_is_due(
            &snapshot,
            "2026-06-23-stop",
            420,
            "2026-06-23-stop"
        ));
    }

    #[test]
    fn missed_stop_from_an_older_run_precedes_the_next_start_and_retries_until_acknowledged() {
        let snapshot = scheduler_run_snapshot(
            "2026-06-22-start",
            &scheduler_settings("22:00", true, "06:00"),
        );
        let due_stop_key = snapshot_stop_is_due(&snapshot, "2026-06-23-stop", 1320, "")
            .then(|| snapshot.stop_key.clone().unwrap());
        let due_start_key = Some("2026-06-23-start".to_string());

        assert_eq!(
            next_scheduler_action(
                due_stop_key.map(|key| (key, snapshot.start_key.clone())),
                due_start_key.clone()
            ),
            Some(SchedulerAction::Stop {
                key: "2026-06-23-stop".to_string(),
                run_key: "2026-06-22-start".to_string()
            })
        );
        assert!(snapshot_stop_is_due(&snapshot, "2026-06-23-stop", 1320, ""));
        assert!(!snapshot_stop_is_due(
            &snapshot,
            "2026-06-23-stop",
            1320,
            "2026-06-23-stop"
        ));
        assert_eq!(
            next_scheduler_action(None, due_start_key),
            Some(SchedulerAction::Start("2026-06-23-start".to_string()))
        );
    }

    #[test]
    fn scheduler_trigger_acknowledgements_are_fenced_to_their_run() {
        let state = serde_json::json!({
            "schedulerTriggeredStartKey": "2026-06-23-start",
            "schedulerLastStartKey": "2026-06-22-start",
            "schedulerLastStopKey": "",
            "schedulerActiveRunSnapshot": {
                "startKey": "2026-06-22-start",
                "stopKey": "2026-06-23-stop"
            }
        });
        let state = state.as_object().unwrap();

        assert!(scheduler_trigger_matches_state(
            state,
            "start",
            "2026-06-23-start",
            "2026-06-23-start"
        ));
        assert!(!scheduler_trigger_matches_state(
            state,
            "start",
            "2026-06-22-start",
            "2026-06-22-start"
        ));
        assert!(scheduler_trigger_matches_state(
            state,
            "stop",
            "2026-06-23-stop",
            "2026-06-22-start"
        ));
        assert!(!scheduler_trigger_matches_state(
            state,
            "stop",
            "2026-06-23-stop",
            "2026-06-23-start"
        ));
    }

    #[test]
    fn missed_same_day_stop_is_due_after_the_calendar_day_changes() {
        let snapshot = scheduler_run_snapshot(
            "2026-06-22-start",
            &scheduler_settings("08:00", true, "18:30"),
        );

        assert!(snapshot_stop_is_due(&snapshot, "2026-06-23-stop", 480, ""));
        assert!(!snapshot_stop_is_due(
            &snapshot,
            "2026-06-23-stop",
            480,
            "2026-06-22-stop"
        ));
    }

    #[test]
    fn a_triggered_but_unacknowledged_run_keeps_its_overdue_stop() {
        let snapshot = scheduler_run_snapshot(
            "2026-06-22-start",
            &scheduler_settings("08:00", true, "18:30"),
        );

        assert!(!snapshot_belongs_to_active_scheduler_run(
            &snapshot,
            "2026-06-21-start",
            "",
            ""
        ));
        assert!(snapshot_belongs_to_active_scheduler_run(
            &snapshot,
            "2026-06-21-start",
            "2026-06-22-start",
            ""
        ));
        assert!(active_snapshot_stop_is_due(
            &snapshot,
            "2026-06-23-stop",
            480,
            ""
        ));
    }

    #[test]
    fn a_new_start_waits_for_the_prior_runs_captured_future_stop() {
        let prior_run = scheduler_run_snapshot(
            "2026-06-22-start",
            &scheduler_settings("22:00", true, "06:00"),
        );

        assert!(active_snapshot_stop_is_pending(&prior_run, ""));
        assert!(!active_snapshot_stop_is_due(
            &prior_run,
            "2026-06-23-stop",
            240,
            ""
        ));
        assert_eq!(
            eligible_start_key(
                true,
                false,
                active_snapshot_stop_is_pending(&prior_run, ""),
                "2026-06-23-start"
            ),
            None
        );

        // A 04:00 start under edited 04:00-12:00 settings cannot replace the
        // previous run's 06:00 stop snapshot. Once that stop is acknowledged,
        // the current-day start is eligible at the next scheduler pass.
        assert!(!active_snapshot_stop_is_pending(
            &prior_run,
            "2026-06-23-stop"
        ));
        assert_eq!(
            eligible_start_key(
                true,
                false,
                active_snapshot_stop_is_pending(&prior_run, "2026-06-23-stop"),
                "2026-06-23-start"
            ),
            Some("2026-06-23-start".to_string())
        );
    }

    #[test]
    fn unacknowledged_current_run_snapshot_does_not_block_start_redelivery() {
        let current_run = scheduler_run_snapshot(
            "2026-06-23-start",
            &scheduler_settings("22:00", true, "06:00"),
        );

        assert!(active_snapshot_stop_is_pending(&current_run, ""));
        assert!(!prior_snapshot_stop_is_pending(
            &current_run,
            "2026-06-23-start",
            ""
        ));
        assert_eq!(
            eligible_start_key(
                true,
                false,
                prior_snapshot_stop_is_pending(&current_run, "2026-06-23-start", ""),
                "2026-06-23-start"
            ),
            Some("2026-06-23-start".to_string())
        );

        assert!(prior_snapshot_stop_is_pending(
            &current_run,
            "2026-06-24-start",
            ""
        ));
    }

    #[test]
    fn an_active_run_without_a_stop_does_not_block_later_starts() {
        let no_stop_run = scheduler_run_snapshot(
            "2026-06-22-start",
            &scheduler_settings("08:00", false, "18:30"),
        );
        assert!(!active_snapshot_stop_is_pending(&no_stop_run, ""));
        assert_eq!(
            eligible_start_key(
                true,
                false,
                active_snapshot_stop_is_pending(&no_stop_run, ""),
                "2026-06-23-start"
            ),
            Some("2026-06-23-start".to_string())
        );
    }

    #[test]
    fn snapshots_same_day_stop_and_disabled_stop() {
        let same_day = scheduler_run_snapshot(
            "2026-06-22-start",
            &scheduler_settings("08:00", true, "18:30"),
        );
        assert_eq!(same_day.stop_key.as_deref(), Some("2026-06-22-stop"));
        assert_eq!(same_day.stop_minute, Some(1110));

        let no_stop = scheduler_run_snapshot(
            "2026-06-22-start",
            &scheduler_settings("08:00", false, "18:30"),
        );
        assert_eq!(no_stop.stop_key, None);
        assert_eq!(no_stop.stop_minute, None);
        assert!(!snapshot_stop_is_due(&no_stop, "2026-06-22-stop", 1200, ""));
    }

    #[test]
    fn stop_requires_same_day_acknowledged_start() {
        assert!(!stop_is_due(
            true,
            Some(480),
            600,
            "",
            "",
            "2026-06-22-start",
            "",
            "2026-06-22-stop",
        ));
        assert!(stop_is_due(
            true,
            Some(480),
            600,
            "2026-06-22-start",
            "",
            "2026-06-22-start",
            "",
            "2026-06-22-stop",
        ));
    }

    #[test]
    fn stop_accepts_process_local_start_when_renderer_ack_is_missing() {
        assert!(stop_is_due(
            true,
            Some(480),
            600,
            "",
            "2026-06-22-start",
            "2026-06-22-start",
            "",
            "2026-06-22-stop",
        ));
    }

    #[test]
    fn overnight_stop_accepts_persisted_start_trigger_when_app_restarts() {
        assert!(overnight_stop_is_due(OvernightStopCheck {
            stop_time_enabled: true,
            start_minute: Some(1320),
            stop_minute: Some(360),
            current_minute: 420,
            previous_day_allowed: true,
            last_start_key: "",
            triggered_start_key: "2026-06-22-start",
            previous_start_key: "2026-06-22-start",
            last_stop_key: "",
            stop_key: "2026-06-23-stop",
        }));
    }

    #[test]
    fn overnight_stop_uses_the_previous_day_start() {
        assert!(overnight_stop_is_due(OvernightStopCheck {
            stop_time_enabled: true,
            start_minute: Some(1320),
            stop_minute: Some(360),
            current_minute: 420,
            previous_day_allowed: true,
            last_start_key: "2026-06-22-start",
            triggered_start_key: "",
            previous_start_key: "2026-06-22-start",
            last_stop_key: "",
            stop_key: "2026-06-23-stop",
        }));
        assert!(!overnight_stop_is_due(OvernightStopCheck {
            stop_time_enabled: true,
            start_minute: Some(1320),
            stop_minute: Some(360),
            current_minute: 1380,
            previous_day_allowed: true,
            last_start_key: "2026-06-22-start",
            triggered_start_key: "",
            previous_start_key: "2026-06-22-start",
            last_stop_key: "",
            stop_key: "2026-06-22-stop",
        }));
        assert!(!overnight_stop_is_due(OvernightStopCheck {
            stop_time_enabled: true,
            start_minute: Some(1320),
            stop_minute: Some(360),
            current_minute: 420,
            previous_day_allowed: false,
            last_start_key: "2026-06-22-start",
            triggered_start_key: "",
            previous_start_key: "2026-06-22-start",
            last_stop_key: "",
            stop_key: "2026-06-23-stop",
        }));
    }

    #[test]
    fn overnight_start_suppression_covers_stop_time_and_weekday_edits() {
        // Legitimate wake inside overnight window without any live edit is NOT suppressed.
        assert!(!should_suppress_overnight_start(
            true,
            true,
            "2026-06-22@23:00-start",
            "",
            false,
            false,
            false,
            false,
            false,
        ));
        // Enabling stop_time, editing stop_time, or adding yesterday's weekday suppresses overnight start.
        assert!(should_suppress_overnight_start(
            true,
            true,
            "2026-06-22@23:00-start",
            "",
            false,
            false,
            true,
            false,
            false,
        ));
        assert!(should_suppress_overnight_start(
            true,
            true,
            "2026-06-22@23:00-start",
            "",
            false,
            false,
            false,
            true,
            false,
        ));
        assert!(should_suppress_overnight_start(
            true,
            true,
            "2026-06-22@23:00-start",
            "",
            false,
            false,
            false,
            false,
            true,
        ));
    }

    #[test]
    fn stale_unacked_triggered_start_clears_only_when_no_stop_or_current_window_applies() {
        // Prior-day unacked trigger with stopTimeEnabled=false is stale next morning.
        assert!(is_stale_unacked_triggered_start(
            "2026-06-22@22:00-start",
            "2026-06-23@22:00-start",
            "2026-06-22@22:00-start",
            false,
            false,
            false,
        ));
        // Pending or due stop keeps the triggered start intact until stop acks.
        assert!(!is_stale_unacked_triggered_start(
            "2026-06-22@22:00-start",
            "2026-06-23@22:00-start",
            "2026-06-22@22:00-start",
            false,
            false,
            true,
        ));
        // Current-day trigger or active overnight window trigger is not stale.
        assert!(!is_stale_unacked_triggered_start(
            "2026-06-23@22:00-start",
            "2026-06-23@22:00-start",
            "2026-06-22@22:00-start",
            false,
            false,
            false,
        ));
        assert!(!is_stale_unacked_triggered_start(
            "2026-06-22@22:00-start",
            "2026-06-23@22:00-start",
            "2026-06-22@22:00-start",
            true,
            false,
            false,
        ));
    }
}
