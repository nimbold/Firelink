use crate::ipc::{
    AppFontSize, CalendarPreference, DownloadCategory, DownloadCategoryRule, FontFamily,
    ListRowDensity, MacOsVisibilityMode, MediaCookieSource, PersistedSettings, PostQueueAction,
    ProxyMode, SchedulerSettings, SettingsTab, Theme, WindowControlStyle,
};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use tauri::{AppHandle, Manager};

#[derive(Clone, Debug, Default)]
pub struct TorrentStartupSettings {
    pub listen_port: String,
    pub dht_listen_port: String,
    pub external_ip: String,
    pub dht_entry_point: String,
    pub dht_entry_point6: String,
    pub dht_listen_addr6: String,
    pub lpd_interface: String,
    pub peer_id_prefix: String,
    pub peer_agent: String,
    pub dht_message_timeout: u32,
    pub ipv6_enabled: bool,
    pub bind_address: String,
    pub disk_cache: String,
}

fn normalize_torrent_startup_value(
    field: &str,
    value: &str,
    normalize: impl Fn(Option<&str>) -> Result<Option<String>, String>,
) -> String {
    match normalize(Some(value)) {
        Ok(Some(value)) => value,
        Ok(None) => String::new(),
        Err(error) => {
            log::error!("invalid persisted {field}; using Aria2 default: {error}");
            String::new()
        }
    }
}

pub fn torrent_startup_settings(settings: Option<&PersistedSettings>) -> TorrentStartupSettings {
    let Some(settings) = settings else {
        return TorrentStartupSettings::default();
    };
    let bind_address = normalize_torrent_startup_value(
        "Torrent bind address",
        &settings.torrent_bind_address,
        crate::queue::normalize_torrent_bind_address,
    );
    let bind_address = if !settings.torrent_ipv6_enabled
        && bind_address
            .parse::<std::net::IpAddr>()
            .is_ok_and(|address| address.is_ipv6())
    {
        log::error!("IPv6 Torrent bind address ignored while IPv6 transport is disabled");
        String::new()
    } else {
        bind_address
    };

    TorrentStartupSettings {
        listen_port: normalize_torrent_startup_value(
            "TCP listen ports",
            &settings.torrent_listen_port,
            |value| crate::queue::normalize_torrent_port_spec(value, "TCP listen ports"),
        ),
        dht_listen_port: normalize_torrent_startup_value(
            "UDP listen ports",
            &settings.torrent_dht_listen_port,
            |value| crate::queue::normalize_torrent_port_spec(value, "UDP listen ports"),
        ),
        external_ip: normalize_torrent_startup_value(
            "Torrent external IP",
            &settings.torrent_external_ip,
            crate::queue::normalize_torrent_external_ip,
        ),
        dht_entry_point: normalize_torrent_startup_value(
            "IPv4 DHT entry point",
            &settings.torrent_dht_entry_point,
            |value| crate::queue::normalize_torrent_dht_entry_point(value, false),
        ),
        dht_entry_point6: normalize_torrent_startup_value(
            "IPv6 DHT entry point",
            &settings.torrent_dht_entry_point6,
            |value| crate::queue::normalize_torrent_dht_entry_point(value, true),
        ),
        dht_listen_addr6: normalize_torrent_startup_value(
            "IPv6 DHT listen address",
            &settings.torrent_dht_listen_addr6,
            crate::queue::normalize_torrent_dht_listen_addr6,
        ),
        lpd_interface: normalize_torrent_startup_value(
            "Torrent LPD interface",
            &settings.torrent_lpd_interface,
            crate::queue::normalize_torrent_lpd_interface,
        ),
        peer_id_prefix: normalize_torrent_startup_value(
            "Torrent peer ID prefix",
            &settings.torrent_peer_id_prefix,
            crate::queue::normalize_torrent_peer_id_prefix,
        ),
        peer_agent: normalize_torrent_startup_value(
            "Torrent peer agent",
            &settings.torrent_peer_agent,
            crate::queue::normalize_torrent_peer_agent,
        ),
        dht_message_timeout: crate::queue::normalize_torrent_dht_message_timeout(
            settings.torrent_dht_message_timeout,
        )
        .unwrap_or(crate::queue::DEFAULT_TORRENT_DHT_MESSAGE_TIMEOUT),
        ipv6_enabled: settings.torrent_ipv6_enabled,
        bind_address,
        disk_cache: crate::queue::normalize_aria2_disk_cache(Some(&settings.aria2_disk_cache))
            .unwrap_or_else(|error| {
                log::error!("invalid persisted Aria2 disk cache; using default: {error}");
                crate::queue::DEFAULT_ARIA2_DISK_CACHE.to_string()
            }),
    }
}

pub fn load_settings<R: tauri::Runtime>(
    app_handle: &AppHandle<R>,
) -> Result<PersistedSettings, String> {
    let database = app_handle.state::<crate::db::DbState>();
    let connection = database.lock()?;
    let stored = crate::db::load_settings(&connection)?
        .ok_or_else(|| "settings are not persisted yet".to_string())?;
    decode_stored_settings(&Value::String(stored))
}

pub fn decode_stored_settings(stored: &Value) -> Result<PersistedSettings, String> {
    let document = decode_document(stored)?;
    let mut state = settings_state(&document)?.clone();
    migrate_visibility_settings(&mut state)?;
    migrate_location_settings(&mut state)?;
    sanitize_persisted_setting_values(&mut state);
    let mut merged = serde_json::to_value(default_settings())
        .map_err(|error| format!("failed to serialize settings defaults: {error}"))?;
    merge_json(&mut merged, &state);

    let mut settings: PersistedSettings = serde_json::from_value(merged)
        .map_err(|error| format!("invalid persisted settings: {error}"))?;
    validate_settings(&mut settings);
    Ok(settings)
}

fn canonicalize_torrent_network_value(
    state: &mut Map<String, Value>,
    key: &str,
    normalize: impl Fn(Option<&str>) -> Result<Option<String>, String>,
) {
    let Some(value) = state.get(key).and_then(Value::as_str) else {
        return;
    };
    let normalized = normalize(Some(value)).ok().flatten().unwrap_or_default();
    state.insert(key.to_string(), Value::String(normalized));
}

pub fn canonicalize_torrent_network_settings(stored: &str) -> Result<String, String> {
    let mut document = decode_document(&Value::String(stored.to_string()))?;
    let state = settings_state_mut(&mut document)?;
    canonicalize_torrent_network_value(state, "torrentListenPort", |value| {
        crate::queue::normalize_torrent_port_spec(value, "TCP listen ports")
    });
    canonicalize_torrent_network_value(state, "torrentDhtListenPort", |value| {
        crate::queue::normalize_torrent_port_spec(value, "UDP listen ports")
    });
    canonicalize_torrent_network_value(state, "torrentExternalIp", crate::queue::normalize_torrent_external_ip);
    canonicalize_torrent_network_value(state, "torrentDhtEntryPoint", |value| {
        crate::queue::normalize_torrent_dht_entry_point(value, false)
    });
    canonicalize_torrent_network_value(state, "torrentDhtEntryPoint6", |value| {
        crate::queue::normalize_torrent_dht_entry_point(value, true)
    });
    canonicalize_torrent_network_value(state, "torrentDhtListenAddr6", crate::queue::normalize_torrent_dht_listen_addr6);
    canonicalize_torrent_network_value(state, "torrentLpdInterface", crate::queue::normalize_torrent_lpd_interface);
    canonicalize_torrent_network_value(state, "torrentPeerIdPrefix", crate::queue::normalize_torrent_peer_id_prefix);
    canonicalize_torrent_network_value(state, "torrentPeerAgent", crate::queue::normalize_torrent_peer_agent);
    canonicalize_torrent_network_value(state, "torrentBindAddress", crate::queue::normalize_torrent_bind_address);
    let disk_cache = state
        .get("aria2DiskCache")
        .and_then(Value::as_str)
        .and_then(|value| crate::queue::normalize_aria2_disk_cache(Some(value)).ok())
        .unwrap_or_else(|| crate::queue::DEFAULT_ARIA2_DISK_CACHE.to_string());
    state.insert("aria2DiskCache".to_string(), Value::String(disk_cache));
    let dht_message_timeout = state
        .get("torrentDhtMessageTimeout")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .and_then(|value| crate::queue::normalize_torrent_dht_message_timeout(value).ok())
        .unwrap_or(crate::queue::DEFAULT_TORRENT_DHT_MESSAGE_TIMEOUT);
    state.insert(
        "torrentDhtMessageTimeout".to_string(),
        Value::Number(serde_json::Number::from(dht_message_timeout)),
    );
    let max_concurrent_seeds = state
        .get("torrentMaxConcurrentSeeds")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .and_then(|value| crate::queue::normalize_torrent_max_concurrent_seeds(value).ok())
        .unwrap_or(crate::queue::DEFAULT_TORRENT_MAX_CONCURRENT_SEEDS);
    state.insert(
        "torrentMaxConcurrentSeeds".to_string(),
        Value::Number(serde_json::Number::from(max_concurrent_seeds)),
    );
    if !state
        .get("torrentSeparateSeedSlots")
        .is_some_and(Value::is_boolean)
    {
        state.insert("torrentSeparateSeedSlots".to_string(), Value::Bool(true));
    }
    if !state
        .get("torrentIpv6Enabled")
        .is_some_and(Value::is_boolean)
    {
        state.insert("torrentIpv6Enabled".to_string(), Value::Bool(true));
    }
    if state
        .get("torrentIpv6Enabled")
        .and_then(Value::as_bool)
        == Some(false)
        && state
            .get("torrentBindAddress")
            .and_then(Value::as_str)
            .and_then(|value| value.parse::<std::net::IpAddr>().ok())
            .is_some_and(|address| address.is_ipv6())
    {
        return Err(
            "IPv6 Torrent bind address requires IPv6 transport to remain enabled".to_string(),
        );
    }
    // Renderer snapshots are also a persistence boundary. Remove malformed
    // scalar values before the document is written so a recoverable default
    // is not hidden behind a hostile value that will fail on the next save or
    // restart. Keep the network canonicalization above first so invalid text
    // fields retain their established empty-string representation.
    let state_value = if document.get("state").is_some() {
        document
            .get_mut("state")
            .ok_or_else(|| "persisted settings state is missing".to_string())?
    } else {
        &mut document
    };
    sanitize_persisted_setting_values(state_value);
    serde_json::to_string(&document)
        .map_err(|error| format!("failed to encode canonical settings: {error}"))
}

/// Normalize one text setting before the frontend commits it to durable state.
/// Keep this on the native boundary so interactive validation and persisted
/// settings use exactly the same Aria2-compatible rules.
pub fn canonicalize_torrent_network_setting(field: &str, value: &str) -> Result<String, String> {
    let normalized = match field {
        "torrentListenPort" => {
            crate::queue::normalize_torrent_port_spec(Some(value), "TCP listen ports")?
        }
        "torrentDhtListenPort" => {
            crate::queue::normalize_torrent_port_spec(Some(value), "UDP listen ports")?
        }
        "torrentExternalIp" => crate::queue::normalize_torrent_external_ip(Some(value))?,
        "torrentDhtEntryPoint" => {
            crate::queue::normalize_torrent_dht_entry_point(Some(value), false)?
        }
        "torrentDhtEntryPoint6" => {
            crate::queue::normalize_torrent_dht_entry_point(Some(value), true)?
        }
        "torrentDhtListenAddr6" => {
            crate::queue::normalize_torrent_dht_listen_addr6(Some(value))?
        }
        "torrentLpdInterface" => crate::queue::normalize_torrent_lpd_interface(Some(value))?,
        "torrentPeerIdPrefix" => crate::queue::normalize_torrent_peer_id_prefix(Some(value))?,
        "torrentPeerAgent" => crate::queue::normalize_torrent_peer_agent(Some(value))?,
        "torrentBindAddress" => crate::queue::normalize_torrent_bind_address(Some(value))?,
        "aria2DiskCache" => return crate::queue::normalize_aria2_disk_cache(Some(value)),
        _ => return Err("unknown Torrent network setting".to_string()),
    };
    Ok(normalized.unwrap_or_default())
}

pub fn update_settings_state(
    app_handle: &AppHandle,
    update: impl FnOnce(&mut Map<String, Value>),
) -> Result<(), String> {
    let database = app_handle.state::<crate::db::DbState>();
    let connection = database.lock()?;
    let stored = crate::db::load_settings(&connection)?
        .ok_or_else(|| "settings are not persisted yet".to_string())?;
    let mut document = decode_document(&Value::String(stored))?;
    update(settings_state_mut(&mut document)?);
    let stored = serde_json::to_string(&document)
        .map_err(|error| format!("failed to encode settings: {error}"))?;
    crate::db::save_settings(&connection, &stored)
}

pub fn preserve_scheduler_runtime_keys(
    existing: Option<&str>,
    incoming: &str,
) -> Result<String, String> {
    let Some(existing) = existing else {
        return Ok(incoming.to_string());
    };
    let existing_document = match decode_document(&Value::String(existing.to_string())) {
        Ok(doc) => doc,
        Err(e) => {
            log::warn!(
                "Failed to decode existing settings, dropping runtime keys: {}",
                e
            );
            return Ok(incoming.to_string());
        }
    };
    let existing_state = match settings_state(&existing_document) {
        Ok(state) => state,
        Err(_) => return Ok(incoming.to_string()),
    };
    let mut incoming_document = decode_document(&Value::String(incoming.to_string()))?;
    let incoming_state = settings_state_mut(&mut incoming_document)?;
    for key in [
        "schedulerLastStartKey",
        "schedulerTriggeredStartKey",
        "schedulerLastStopKey",
        "schedulerActiveRunSnapshot",
        "schedulerSuppressedStartKey",
    ] {
        if let Some(value) = existing_state.get(key) {
            incoming_state.insert(key.to_string(), value.clone());
        }
    }
    // Cancel the captured stop durably when the user disables scheduling,
    // edits the active schedule configuration, or ends a scheduled run via
    // pause/completion. Retain the last start identity to prevent replay and
    // legacy stop inference while ensuring stale stops cannot fire later or
    // block an edited schedule for 24h.
    let scheduler_disabled = incoming_state
        .get("scheduler")
        .and_then(|value| value.get("enabled"))
        == Some(&Value::Bool(false));
    let start_time_changed = matches!(
        (existing_state.get("scheduler"), incoming_state.get("scheduler")),
        (Some(Value::Object(prev)), Some(Value::Object(next)))
            if prev.get("startTime") != next.get("startTime")
    );
    let scheduler_config_changed = matches!(
        (existing_state.get("scheduler"), incoming_state.get("scheduler")),
        (Some(Value::Object(prev)), Some(Value::Object(next)))
            if ["startTime", "stopTime", "stopTimeEnabled", "everyday", "selectedDays", "selectedQueueIds"]
                .iter()
                .any(|field| prev.get(*field) != next.get(*field))
    );
    let is_running = incoming_state
        .get("schedulerRunning")
        .and_then(Value::as_bool)
        == Some(true);
    let scheduler_run_ended = existing_state
        .get("schedulerRunning")
        .and_then(Value::as_bool)
        == Some(true)
        && !is_running;
    let retire_stop_snapshot = |state: &mut serde_json::Map<String, Value>, start_key: &str| {
        if start_key.is_empty() {
            state.remove("schedulerActiveRunSnapshot");
        } else {
            state.insert(
                "schedulerActiveRunSnapshot".into(),
                serde_json::json!({
                    "startKey": start_key,
                    "stopKey": null,
                    "stopMinute": null,
                    "queueIds": null
                }),
            );
        }
    };
    if scheduler_disabled {
        incoming_state.remove("schedulerSuppressedStartKey");
        incoming_state.remove("schedulerTriggeredStartKey");
        let last_start = incoming_state
            .get("schedulerLastStartKey")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        retire_stop_snapshot(incoming_state, &last_start);
    } else {
        if scheduler_config_changed {
            let last_start = incoming_state
                .get("schedulerLastStartKey")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let triggered_start = incoming_state
                .get("schedulerTriggeredStartKey")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if start_time_changed || !is_running {
                if start_time_changed {
                    incoming_state.remove("schedulerTriggeredStartKey");
                }
                retire_stop_snapshot(incoming_state, &last_start);
            } else if let Some(Value::Object(scheduler_obj)) = incoming_state.get("scheduler") {
                let start_time = scheduler_obj
                    .get("startTime")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let stop_time_enabled = scheduler_obj
                    .get("stopTimeEnabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let stop_time = scheduler_obj
                    .get("stopTime")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let selected_queue_ids = scheduler_obj
                    .get("selectedQueueIds")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                let existing_snapshot = incoming_state.get("schedulerActiveRunSnapshot");
                let existing_snapshot_has_live_stop = existing_snapshot
                    .and_then(|value| value.get("stopKey"))
                    .and_then(Value::as_str)
                    .is_some_and(|value| !value.is_empty());
                let existing_snapshot_has_live_queues = existing_snapshot
                    .and_then(|value| value.get("queueIds"))
                    .is_some_and(Value::is_array);
                let existing_snapshot_start = existing_snapshot
                    .and_then(|value| value.get("startKey"))
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned);
                // Only rebuild `schedulerActiveRunSnapshot` when an actual
                // scheduled run is currently active (owning an unretired
                // snapshot with either a live stopKey or live queueIds array,
                // or matching an unacknowledged scheduled trigger). Retired
                // snapshots explicitly clear both stopKey and queueIds to null,
                // so a manual "Run Now" session never resurrects a prior run's
                // stop snapshot.
                let active_start_key = if existing_snapshot_has_live_stop
                    || existing_snapshot_has_live_queues
                {
                    existing_snapshot_start
                } else if !triggered_start.is_empty()
                    && existing_snapshot_start.as_deref() != Some(triggered_start.as_str())
                {
                    Some(triggered_start)
                } else if existing_snapshot.is_none()
                    && !triggered_start.is_empty()
                {
                    Some(triggered_start)
                } else {
                    None
                };
                if let Some(active_start_key) = active_start_key {
                    let updated_snapshot = crate::scheduler::scheduler_run_snapshot_from_fields(
                        &active_start_key,
                        &start_time,
                        stop_time_enabled,
                        &stop_time,
                        selected_queue_ids,
                    );
                    if let Ok(encoded) = serde_json::to_value(updated_snapshot) {
                        incoming_state.insert("schedulerActiveRunSnapshot".into(), encoded);
                    }
                }
            }
        }
        if scheduler_run_ended {
            // Never strip `schedulerTriggeredStartKey` on a run-ended save:
            // the renderer persists `schedulerRunning: false` before calling
            // `ack_schedule_trigger`, which requires `schedulerTriggeredStartKey`
            // to match the pending trigger. Only retire a snapshot belonging to
            // the already-acknowledged run when no newer trigger is in flight.
            let last_start = incoming_state
                .get("schedulerLastStartKey")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let triggered_start = incoming_state
                .get("schedulerTriggeredStartKey")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let has_distinct_unacked_trigger =
                !triggered_start.is_empty() && triggered_start != last_start;
            if !has_distinct_unacked_trigger {
                retire_stop_snapshot(incoming_state, &last_start);
            }
        }
    }
    serde_json::to_string(&incoming_document)
        .map_err(|error| format!("failed to encode persisted settings: {error}"))
}

pub fn preserve_portable_pairing_token(
    existing: Option<&str>,
    incoming: &str,
) -> Result<String, String> {
    let Some(existing) = existing else {
        return Ok(incoming.to_string());
    };

    let existing_document = decode_document(&Value::String(existing.to_string()))?;
    let existing_state = settings_state(&existing_document)?;
    let Some(token) = existing_state
        .get("extensionPairingToken")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
    else {
        return Ok(incoming.to_string());
    };

    let mut incoming_document = decode_document(&Value::String(incoming.to_string()))?;
    let incoming_state = settings_state_mut(&mut incoming_document)?;
    let incoming_token_present = incoming_state
        .get("extensionPairingToken")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.trim().is_empty());
    if !incoming_token_present {
        incoming_state.insert(
            "extensionPairingToken".to_string(),
            Value::String(token.to_string()),
        );
    }

    serde_json::to_string(&incoming_document)
        .map_err(|error| format!("failed to encode portable settings: {error}"))
}

fn decode_document(stored: &Value) -> Result<Value, String> {
    match stored {
        Value::String(text) => serde_json::from_str(text)
            .map_err(|error| format!("failed to parse persisted settings: {error}")),
        Value::Object(_) => Ok(stored.clone()),
        _ => Err("persisted settings must be a JSON string or object".to_string()),
    }
}

fn settings_state(document: &Value) -> Result<&Value, String> {
    if let Some(state) = document.get("state") {
        if !state.is_object() {
            return Err("persisted settings state must be an object".to_string());
        }
        Ok(state)
    } else if document.is_object() {
        Ok(document)
    } else {
        Err("persisted settings must be an object".to_string())
    }
}

fn settings_state_mut(document: &mut Value) -> Result<&mut Map<String, Value>, String> {
    let has_envelope = document.get("state").is_some();
    let state = if has_envelope {
        document
            .get_mut("state")
            .ok_or_else(|| "persisted settings state is missing".to_string())?
    } else {
        document
    };
    state
        .as_object_mut()
        .ok_or_else(|| "persisted settings state must be an object".to_string())
}

fn merge_json(target: &mut Value, source: &Value) {
    match (target, source) {
        (Value::Object(target), Value::Object(source)) => {
            for (key, value) in source {
                if let Some(target_value) = target.get_mut(key) {
                    if json_value_types_match(target_value, value) {
                        merge_json(target_value, value);
                    }
                } else {
                    target.insert(key.clone(), value.clone());
                }
            }
        }
        (target, source) if json_value_types_match(target, source) => *target = source.clone(),
        _ => {}
    }
}

fn json_value_types_match(left: &Value, right: &Value) -> bool {
    matches!(
        (left, right),
        (Value::Null, Value::Null)
            | (Value::Bool(_), Value::Bool(_))
            | (Value::Number(_), Value::Number(_))
            | (Value::String(_), Value::String(_))
            | (Value::Array(_), Value::Array(_))
            | (Value::Object(_), Value::Object(_))
    )
}

fn sanitize_persisted_setting_values(state: &mut Value) {
    let Some(state) = state.as_object_mut() else {
        return;
    };

    let main_window_size = state
        .get("mainWindowSize")
        .cloned()
        .and_then(|value| serde_json::from_value::<crate::ipc::MainWindowSize>(value).ok())
        .and_then(|size| crate::window_geometry::normalize_main_window_size(Some(&size)));
    match main_window_size {
        Some(size) => {
            state.insert(
                "mainWindowSize".to_string(),
                serde_json::to_value(size).expect("main window size is serializable"),
            );
        }
        None => {
            state.remove("mainWindowSize");
        }
    }

    sanitize_integer_setting(state, "maxConcurrentDownloads", |value| value.as_u64().is_some());
    sanitize_integer_setting(state, "perServerConnections", |value| value.as_i64().is_some());
    sanitize_integer_setting(state, "maxAutomaticRetries", |value| value.as_i64().is_some());
    sanitize_integer_setting(state, "minimumNormalDownloadSpeedKiB", |value| value.as_u64().is_some());
    sanitize_integer_setting(state, "lastCustomSpeedLimitKiB", |value| value.as_u64().is_some());
    sanitize_allowed_string(state, "lastCustomSpeedLimitUnit", &["KB/s", "MB/s"]);
    sanitize_integer_setting(state, "proxyPort", |value| {
        value
            .as_u64()
            .is_some_and(|value| (1..=u16::MAX as u64).contains(&value))
    });
    sanitize_integer_setting(state, "torrentMaxOpenFiles", |value| {
        value
            .as_u64()
            .is_some_and(|value| {
                (crate::queue::MIN_TORRENT_MAX_OPEN_FILES as u64..=
                    crate::queue::MAX_TORRENT_MAX_OPEN_FILES as u64)
                    .contains(&value)
            })
    });
    sanitize_integer_setting(state, "torrentDhtMessageTimeout", |value| {
        value.as_u64().and_then(|value| u32::try_from(value).ok()).is_some_and(|value| {
            (crate::queue::MIN_TORRENT_DHT_MESSAGE_TIMEOUT
                ..=crate::queue::MAX_TORRENT_DHT_MESSAGE_TIMEOUT)
                .contains(&value)
        })
    });
    sanitize_integer_setting(state, "torrentMaxConcurrentSeeds", |value| {
        value.as_u64().and_then(|value| u32::try_from(value).ok()).is_some_and(|value| {
            (crate::queue::MIN_TORRENT_MAX_CONCURRENT_SEEDS
                ..=crate::queue::MAX_TORRENT_MAX_CONCURRENT_SEEDS)
                .contains(&value)
        })
    });
    for key in [
        "categorySubfoldersEnabled",
        "logsEnabled",
        "isSidebarVisible",
        "isFoldersCollapsed",
        "schedulerRunning",
        "retryNotFoundErrors",
        "adaptiveMirrorSelection",
        "showNotifications",
        "playCompletionSound",
        "autoAddClipboardLinks",
        "autoStartDownloads",
        "showDockBadge",
        "showMenuBarIcon",
        "hideDockIconWhenClosed",
        "torrentEnableDht",
        "torrentEnableDht6",
        "torrentEnablePex",
        "torrentEnableLpd",
        "torrentSeparateSeedSlots",
        "torrentIpv6Enabled",
        "askWhereToSaveEachFile",
        "rememberLastUsedDownloadDirectory",
        "preventsSleepWhileDownloading",
        "preventsDisplaySleepWhileDownloading",
        "autoCheckUpdates",
        "keychainAccessGranted",
        "externalHandoffApiEnabled",
    ] {
        sanitize_boolean_setting(state, key);
    }
    for key in [
        "proxyHost",
        "proxyBypass",
        "customUserAgent",
        "globalSpeedLimit",
        "torrentOverallUploadLimit",
        "baseDownloadFolder",
        "mediaCookieFile",
        "schedulerLastStartKey",
        "schedulerLastStopKey",
    ] {
        sanitize_string_setting(state, key);
    }
    if let Some(Value::String(raw_bypass)) = state.get("proxyBypass") {
        let sanitized = crate::network::sanitize_proxy_bypass(raw_bypass);
        state.insert("proxyBypass".to_string(), Value::String(sanitized));
    }
    if let Some(raw_media_defaults) = state.get("mediaDefaults") {
        if let Ok(parsed) = serde_json::from_value::<crate::media_options::MediaDefaults>(raw_media_defaults.clone()) {
            let normalized = crate::media_options::normalize_media_defaults(&parsed);
            if let Ok(encoded) = serde_json::to_value(normalized) {
                state.insert("mediaDefaults".to_string(), encoded);
            }
        } else {
            state.remove("mediaDefaults");
        }
    }
    if let Some(presets) = state.get("speedLimitPresetValues") {
        if !presets.is_array() {
            state.remove("speedLimitPresetValues");
        } else if let Some(presets_arr) = state.get_mut("speedLimitPresetValues").and_then(Value::as_array_mut) {
            presets_arr.retain(|v| v.as_f64().is_some_and(|f| f.is_finite() && f > 0.0));
            if presets_arr.is_empty() {
                state.remove("speedLimitPresetValues");
            }
        }
    }
    if let Some(roots) = state.get("approvedDownloadRoots") {
        if !roots.is_array() {
            state.remove("approvedDownloadRoots");
        } else if let Some(roots_arr) = state.get_mut("approvedDownloadRoots").and_then(Value::as_array_mut) {
            roots_arr.retain(|v| v.as_str().is_some());
        }
    }
    if let Some(active_ids) = state.get("schedulerActiveDownloadIds") {
        if !active_ids.is_array() {
            state.remove("schedulerActiveDownloadIds");
        } else if let Some(ids_arr) = state.get_mut("schedulerActiveDownloadIds").and_then(Value::as_array_mut) {
            ids_arr.retain(|v| v.as_str().is_some_and(|id| !id.trim().is_empty()));
        }
    }
    if !state
        .get("schedulerActiveDownloadIds")
        .and_then(Value::as_array)
        .is_some_and(|ids| !ids.is_empty())
    {
        state.insert("schedulerRunning".to_string(), Value::Bool(false));
    }
    if let Some(overrides) = state.get("categoryDirectoryOverrides") {
        if !overrides.is_object() {
            state.remove("categoryDirectoryOverrides");
        }
    }
    if let Some(subfolders) = state.get("categorySubfolders") {
        if !subfolders.is_object() {
            state.remove("categorySubfolders");
        }
    }
    if let Some(categories) = state.get("downloadCategories") {
        if !categories.is_array() {
            state.remove("downloadCategories");
        }
    }
    sanitize_torrent_network_string(state, "torrentListenPort", |value| {
        crate::queue::normalize_torrent_port_spec(Some(value), "TCP listen ports").is_ok()
    });
    sanitize_torrent_network_string(state, "torrentDhtListenPort", |value| {
        crate::queue::normalize_torrent_port_spec(Some(value), "UDP listen ports").is_ok()
    });
    sanitize_torrent_network_string(state, "torrentExternalIp", |value| {
        crate::queue::normalize_torrent_external_ip(Some(value)).is_ok()
    });
    sanitize_torrent_network_string(state, "torrentDhtEntryPoint", |value| {
        crate::queue::normalize_torrent_dht_entry_point(Some(value), false).is_ok()
    });
    sanitize_torrent_network_string(state, "torrentDhtEntryPoint6", |value| {
        crate::queue::normalize_torrent_dht_entry_point(Some(value), true).is_ok()
    });
    sanitize_torrent_network_string(state, "torrentDhtListenAddr6", |value| {
        crate::queue::normalize_torrent_dht_listen_addr6(Some(value)).is_ok()
    });
    sanitize_torrent_network_string(state, "torrentLpdInterface", |value| {
        crate::queue::normalize_torrent_lpd_interface(Some(value)).is_ok()
    });
    sanitize_torrent_network_string(state, "torrentPeerIdPrefix", |value| {
        crate::queue::normalize_torrent_peer_id_prefix(Some(value)).is_ok()
    });
    sanitize_torrent_network_string(state, "torrentPeerAgent", |value| {
        crate::queue::normalize_torrent_peer_agent(Some(value)).is_ok()
    });
    sanitize_torrent_network_string(state, "torrentBindAddress", |value| {
        crate::queue::normalize_torrent_bind_address(Some(value)).is_ok()
    });
    sanitize_torrent_network_string(state, "aria2DiskCache", |value| {
        crate::queue::normalize_aria2_disk_cache(Some(value)).is_ok()
    });
    sanitize_allowed_string(
        state,
        "theme",
        &["system", "light", "dark", "dracula", "nord"],
    );
    sanitize_allowed_string(
        state,
        "fontFamily",
        &[
            "system",
            "inter",
            "outfit",
            "vazirmatn",
            "noto-sans-hebrew",
            "noto-sans-sc",
            "roboto",
            "serif",
            "monospace",
        ],
    );
    sanitize_allowed_string(
        state,
        "windowControlStyle",
        &["auto", "macos", "windows", "gnome", "minimal"],
    );
    sanitize_allowed_string(
        state,
        "language",
        &["system", "en", "zh-CN", "he", "fa", "uk", "ru"],
    );
    sanitize_allowed_string(state, "calendarPreference", &["gregorian", "persian", "hebrew"]);
    sanitize_allowed_string(state, "sidebarPosition", &["auto", "left", "right"]);
    sanitize_allowed_string(state, "appFontSize", &["small", "standard", "large"]);
    sanitize_allowed_string(state, "listRowDensity", &["compact", "standard", "relaxed"]);
    if let Some(value) = state.get("macOsVisibilityMode") {
        if !value
            .as_str()
            .is_some_and(|mode| matches!(mode, "both" | "dock" | "menuBar"))
        {
            state.insert(
                "macOsVisibilityMode".to_string(),
                Value::String("both".to_string()),
            );
        }
    }
    sanitize_allowed_string(state, "activeSettingsTab", &[
        "downloads",
        "lookandfeel",
        "network",
        "locations",
        "sitelogins",
        "power",
        "engine",
        "integrations",
        "about",
    ]);
    sanitize_allowed_string(state, "proxyMode", &["none", "system", "custom"]);
    sanitize_allowed_string(
        state,
        "mediaCookieSource",
        &[
            "none", "safari", "chrome", "chromium", "firefox", "edge", "brave", "opera",
            "vivaldi", "whale",
        ],
    );
    sanitize_media_cookie_browser_profiles(state);

    if let Some(scheduler) = state.get_mut("scheduler").and_then(Value::as_object_mut) {
        sanitize_allowed_string(
            scheduler,
            "postQueueAction",
            &["none", "sleep", "restart", "shutdown"],
        );
        for key in ["enabled", "stopTimeEnabled", "everyday"] {
            sanitize_boolean_setting(scheduler, key);
        }
        for key in ["startTime", "stopTime"] {
            sanitize_string_setting(scheduler, key);
        }
        if let Some(days) = scheduler.get("selectedDays") {
            if !days.is_array() {
                scheduler.remove("selectedDays");
            } else if let Some(days_arr) = scheduler.get_mut("selectedDays").and_then(Value::as_array_mut) {
                days_arr.retain(|v| v.as_u64().is_some_and(|n| n <= 6));
                if days_arr.is_empty() {
                    scheduler.remove("selectedDays");
                }
            }
        }
        if let Some(queue_ids) = scheduler.get("selectedQueueIds") {
            if !queue_ids.is_array() {
                scheduler.remove("selectedQueueIds");
            } else if let Some(queue_ids_arr) = scheduler.get_mut("selectedQueueIds").and_then(Value::as_array_mut) {
                queue_ids_arr.retain(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()));
                if queue_ids_arr.is_empty() {
                    scheduler.remove("selectedQueueIds");
                }
            }
        }
    }

    if let Some(logins) = state.get_mut("siteLogins").and_then(Value::as_array_mut) {
        logins.retain(|login| {
            let Some(login) = login.as_object() else {
                return false;
            };
            ["id", "urlPattern", "username"]
                .into_iter()
                .all(|key| login.get(key).and_then(Value::as_str).is_some())
        });
    }
}

fn sanitize_integer_setting(
    state: &mut serde_json::Map<String, Value>,
    key: &str,
    is_valid: impl Fn(&Value) -> bool,
) {
    if state.get(key).is_some_and(|value| !is_valid(value)) {
        state.remove(key);
    }
}

fn sanitize_boolean_setting(state: &mut serde_json::Map<String, Value>, key: &str) {
    if state.get(key).is_some_and(|value| !value.is_boolean()) {
        state.remove(key);
    }
}

fn sanitize_string_setting(state: &mut serde_json::Map<String, Value>, key: &str) {
    if state.get(key).is_some_and(|value| !value.is_string()) {
        state.remove(key);
    }
}

fn sanitize_media_cookie_browser_profiles(state: &mut serde_json::Map<String, Value>) {
    const BROWSERS: &[&str] = &[
        "safari", "chrome", "chromium", "firefox", "edge", "brave", "opera", "vivaldi",
        "whale",
    ];

    if state
        .get("mediaCookieBrowserProfiles")
        .is_some_and(|value| !value.is_object())
    {
        state.remove("mediaCookieBrowserProfiles");
        return;
    }

    if let Some(profiles) = state
        .get_mut("mediaCookieBrowserProfiles")
        .and_then(Value::as_object_mut)
    {
        profiles.retain(|browser, profile| {
            BROWSERS.contains(&browser.as_str())
                && profile
                    .as_str()
                    .is_some_and(|path| !path.trim().is_empty())
        });
        for profile in profiles.values_mut() {
            if let Some(path) = profile.as_str().map(str::trim) {
                *profile = Value::String(path.to_string());
            }
        }
    }
}

fn sanitize_torrent_network_string(
    state: &mut serde_json::Map<String, Value>,
    key: &str,
    is_valid: impl Fn(&str) -> bool,
) {
    if state
        .get(key)
        .and_then(Value::as_str)
        .is_some_and(|value| !is_valid(value))
    {
        state.remove(key);
    }
}

fn sanitize_allowed_string(
    state: &mut serde_json::Map<String, Value>,
    key: &str,
    allowed: &[&str],
) {
    let valid = state
        .get(key)
        .and_then(Value::as_str)
        .is_some_and(|value| allowed.contains(&value));
    if state.contains_key(key) && !valid {
        state.remove(key);
    }
}

fn validate_settings(settings: &mut PersistedSettings) {
    settings.media_cookie_browser_profiles.retain(|browser, profile| {
        matches!(
            browser.as_str(),
            "safari" | "chrome" | "chromium" | "firefox" | "edge" | "brave" | "opera"
                | "vivaldi" | "whale"
        ) && !profile.trim().is_empty()
    });
    for profile in settings.media_cookie_browser_profiles.values_mut() {
        *profile = profile.trim().to_string();
    }
    settings.media_defaults = crate::media_options::normalize_media_defaults(&settings.media_defaults);
    settings.proxy_bypass = crate::network::sanitize_proxy_bypass(&settings.proxy_bypass);
    settings.main_window_size = crate::window_geometry::normalize_main_window_size(
        settings.main_window_size.as_ref(),
    );
    if settings.max_concurrent_downloads == 0 {
        settings.max_concurrent_downloads = default_settings().max_concurrent_downloads;
    }
    settings.max_concurrent_downloads = settings.max_concurrent_downloads.min(12);
    settings.per_server_connections = settings.per_server_connections.clamp(1, 16);
    settings.max_automatic_retries = settings.max_automatic_retries.clamp(0, 10);
    settings.minimum_normal_download_speed_ki_b =
        crate::queue::normalize_minimum_normal_download_speed_kib(
            settings.minimum_normal_download_speed_ki_b,
        )
        .unwrap_or_default();
    settings.global_speed_limit = crate::normalize_speed_limit_for_aria2(&settings.global_speed_limit)
        .unwrap_or_default();
    settings.torrent_overall_upload_limit = crate::normalize_speed_limit_for_aria2(
        &settings.torrent_overall_upload_limit,
    )
    .unwrap_or_default();
    settings.torrent_max_open_files = crate::queue::normalize_torrent_max_open_files(
        settings.torrent_max_open_files,
    )
    .unwrap_or(crate::queue::DEFAULT_TORRENT_MAX_OPEN_FILES);
    settings.torrent_dht_message_timeout = crate::queue::normalize_torrent_dht_message_timeout(
        settings.torrent_dht_message_timeout,
    )
    .unwrap_or(crate::queue::DEFAULT_TORRENT_DHT_MESSAGE_TIMEOUT);
    settings.torrent_max_concurrent_seeds = crate::queue::normalize_torrent_max_concurrent_seeds(
        settings.torrent_max_concurrent_seeds,
    )
        .unwrap_or(crate::queue::DEFAULT_TORRENT_MAX_CONCURRENT_SEEDS);
    settings.torrent_bind_address = crate::queue::normalize_torrent_bind_address(
        Some(&settings.torrent_bind_address),
    )
    .ok()
    .flatten()
    .unwrap_or_default();
    if !settings.torrent_ipv6_enabled
        && settings
            .torrent_bind_address
            .parse::<std::net::IpAddr>()
            .is_ok_and(|address| address.is_ipv6())
    {
        log::warn!("clearing IPv6 Torrent bind address while IPv6 transport is disabled");
        settings.torrent_bind_address.clear();
    }
    settings.aria2_disk_cache = crate::queue::normalize_aria2_disk_cache(Some(&settings.aria2_disk_cache))
        .unwrap_or_else(|_| crate::queue::DEFAULT_ARIA2_DISK_CACHE.to_string());
    settings.torrent_listen_port = crate::queue::normalize_torrent_port_spec(
        Some(&settings.torrent_listen_port),
        "TCP listen ports",
    )
    .ok()
    .flatten()
    .unwrap_or_default();
    settings.torrent_dht_listen_port = crate::queue::normalize_torrent_port_spec(
        Some(&settings.torrent_dht_listen_port),
        "UDP listen ports",
    )
    .ok()
    .flatten()
    .unwrap_or_default();
    settings.torrent_external_ip = crate::queue::normalize_torrent_external_ip(
        Some(&settings.torrent_external_ip),
    )
    .ok()
    .flatten()
    .unwrap_or_default();
    settings.torrent_dht_entry_point = crate::queue::normalize_torrent_dht_entry_point(
        Some(&settings.torrent_dht_entry_point),
        false,
    )
    .ok()
    .flatten()
    .unwrap_or_default();
    settings.torrent_dht_entry_point6 = crate::queue::normalize_torrent_dht_entry_point(
        Some(&settings.torrent_dht_entry_point6),
        true,
    )
    .ok()
    .flatten()
    .unwrap_or_default();
    settings.torrent_dht_listen_addr6 = crate::queue::normalize_torrent_dht_listen_addr6(
        Some(&settings.torrent_dht_listen_addr6),
    )
    .ok()
    .flatten()
    .unwrap_or_default();
    settings.torrent_lpd_interface = crate::queue::normalize_torrent_lpd_interface(
        Some(&settings.torrent_lpd_interface),
    )
    .ok()
    .flatten()
    .unwrap_or_default();
    settings.torrent_peer_id_prefix = crate::queue::normalize_torrent_peer_id_prefix(
        Some(&settings.torrent_peer_id_prefix),
    )
    .ok()
    .flatten()
    .unwrap_or_default();
    settings.torrent_peer_agent = crate::queue::normalize_torrent_peer_agent(
        Some(&settings.torrent_peer_agent),
    )
    .ok()
    .flatten()
    .unwrap_or_default();
    settings.last_custom_speed_limit_ki_b = settings.last_custom_speed_limit_ki_b.clamp(1, 10_485_760);
    settings.speed_limit_preset_values.retain(|v| v.is_finite() && *v > 0.0);
    if settings.speed_limit_preset_values.is_empty() {
        settings.speed_limit_preset_values = default_settings().speed_limit_preset_values;
    }
    settings.scheduler.selected_days.retain(|d| (0..=6).contains(d));
    if settings.scheduler.selected_days.is_empty() {
        settings.scheduler.selected_days = default_settings().scheduler.selected_days;
    }
    settings.scheduler.selected_queue_ids.retain(|q| !q.trim().is_empty());
    if settings.scheduler.selected_queue_ids.is_empty() {
        settings.scheduler.selected_queue_ids = default_settings().scheduler.selected_queue_ids;
    }
    if !matches!(
        settings.last_custom_speed_limit_unit.as_str(),
        "KB/s" | "MB/s"
    ) {
        settings.last_custom_speed_limit_unit = default_settings().last_custom_speed_limit_unit;
    }
    settings.download_categories = sanitize_download_categories(
        &settings.download_categories,
        &settings.category_subfolders,
        &settings.category_directory_overrides,
    );
    let (subfolders, overrides) = project_category_maps(&settings.download_categories);
    settings.category_subfolders = subfolders;
    settings.category_directory_overrides = overrides;
}

pub const MAX_CUSTOM_CATEGORIES: usize = 50;
pub const MAX_EXTENSIONS_PER_CATEGORY: usize = 64;
pub const MAX_CATEGORY_NAME_CHARS: usize = 48;
pub const MAX_CATEGORY_ID_LEN: usize = 64;

const ALLOWED_CATEGORY_ICONS: &[&str] = &[
    "music",
    "film",
    "archive",
    "file-text",
    "image",
    "box",
    "magnet",
    "file-question",
    "book-open",
    "code",
    "file-code",
    "type",
    "palette",
    "folder",
    "database",
    "terminal",
    "globe",
    "gamepad",
    "cpu",
    "sparkles",
];

const ALLOWED_CATEGORY_COLORS: &[&str] = &[
    "pink",
    "red",
    "amber",
    "blue",
    "purple",
    "indigo",
    "violet",
    "slate",
    "emerald",
    "sky",
    "teal",
    "orange",
    "rose",
];

pub fn default_download_categories() -> Vec<DownloadCategoryRule> {
    let specs: &[(&str, &str, &str, &[&str])] = &[
        (
            DownloadCategory::MUSICS,
            "music",
            "pink",
            &[
                "mp3", "wav", "aac", "flac", "ogg", "m4a", "wma", "alac", "ape", "mid", "midi",
            ],
        ),
        (
            DownloadCategory::MOVIES,
            "film",
            "red",
            &[
                "mp4", "mkv", "avi", "mov", "wmv", "flv", "webm", "m4v", "mpeg", "mpg", "3gp",
                "ts", "vob",
            ],
        ),
        (
            DownloadCategory::COMPRESSED,
            "archive",
            "amber",
            &[
                "zip", "rar", "7z", "tar", "gz", "xz", "bz2", "lz", "lzma", "zst", "iso", "cab",
                "tgz", "tbz", "z", "sit", "sitx",
            ],
        ),
        (
            DownloadCategory::DOCUMENTS,
            "file-text",
            "blue",
            &[
                "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "rtf", "csv", "md",
                "epub", "mobi", "azw3",
            ],
        ),
        (
            DownloadCategory::PICTURES,
            "image",
            "purple",
            &[
                "jpg", "jpeg", "png", "gif", "webp", "bmp", "tiff", "svg", "ico", "heic", "raw",
                "psd", "ai",
            ],
        ),
        (
            DownloadCategory::APPLICATIONS,
            "box",
            "indigo",
            &[
                "exe", "msi", "bat", "cmd", "app", "dmg", "pkg", "apk", "appx", "deb", "rpm",
                "appimage", "run", "sh", "bin", "jar",
            ],
        ),
        (DownloadCategory::TORRENTS, "magnet", "violet", &["torrent"]),
        (DownloadCategory::OTHER, "file-question", "slate", &[]),
    ];

    specs
        .iter()
        .map(|(id, icon, color, extensions)| DownloadCategoryRule {
            id: (*id).to_string(),
            name: String::new(),
            is_built_in: true,
            extensions: extensions.iter().map(|ext| (*ext).to_string()).collect(),
            subfolder: (*id).to_string(),
            directory_override: None,
            icon: (*icon).to_string(),
            color: (*color).to_string(),
        })
        .collect()
}

pub fn normalize_extension_token(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_start_matches('.').to_ascii_lowercase();
    if trimmed.is_empty()
        || trimmed.len() > 32
        || trimmed.contains("..")
        || trimmed.bytes().filter(|&b| b == b'.').count() > 2
    {
        return None;
    }
    let bytes = trimmed.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return None;
    }
    let last = bytes[bytes.len() - 1];
    if !(last.is_ascii_alphanumeric() || last == b'+') {
        return None;
    }
    if !bytes.iter().all(|b| {
        b.is_ascii_alphanumeric() || matches!(*b, b'.' | b'_' | b'-' | b'+')
    }) {
        return None;
    }
    Some(trimmed)
}

fn is_valid_custom_category_id(id: &str) -> bool {
    if id.len() > MAX_CATEGORY_ID_LEN {
        return false;
    }
    let Some(suffix) = id.strip_prefix("custom:") else {
        return false;
    };
    let bytes = suffix.as_bytes();
    !bytes.is_empty()
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'_' | b'-'))
}

fn normalize_category_name(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|ch| !ch.is_control())
        .take(MAX_CATEGORY_NAME_CHARS)
        .collect::<String>()
        .trim()
        .to_string()
}

fn sanitize_category_icon(icon: &str, fallback: &str) -> String {
    if ALLOWED_CATEGORY_ICONS.contains(&icon) {
        icon.to_string()
    } else {
        fallback.to_string()
    }
}

fn sanitize_category_color(color: &str, fallback: &str) -> String {
    if ALLOWED_CATEGORY_COLORS.contains(&color) {
        color.to_string()
    } else {
        fallback.to_string()
    }
}

struct RawDownloadCategoryRule {
    id: String,
    name: String,
    extensions: Option<Vec<String>>,
    subfolder: Option<String>,
    directory_override: Option<String>,
    icon: String,
    color: String,
}

fn normalize_dedup_extensions(raw: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for ext in raw {
        if let Some(normalized) = normalize_extension_token(ext) {
            if seen.insert(normalized.clone()) {
                out.push(normalized);
                if out.len() >= MAX_EXTENSIONS_PER_CATEGORY {
                    break;
                }
            }
        }
    }
    out
}

fn sanitize_raw_download_categories(
    raw_rules: &[RawDownloadCategoryRule],
    legacy_subfolders: &HashMap<String, String>,
    legacy_overrides: &HashMap<String, String>,
) -> Vec<DownloadCategoryRule> {
    let defaults = default_download_categories();
    let built_in_by_id: HashMap<&str, &DownloadCategoryRule> = defaults
        .iter()
        .map(|rule| (rule.id.as_str(), rule))
        .collect();
    let built_in_ids_lower: HashSet<String> = defaults
        .iter()
        .map(|rule| rule.id.to_ascii_lowercase())
        .collect();

    let mut seen_ids = HashSet::new();
    let mut provided_built_ins: HashMap<String, DownloadCategoryRule> = HashMap::new();
    let mut custom_rules: Vec<DownloadCategoryRule> = Vec::new();

    for rule in raw_rules {
        let trimmed_id = rule.id.trim();
        let id_lower = trimmed_id.to_ascii_lowercase();
        if trimmed_id.is_empty() || seen_ids.contains(&id_lower) {
            continue;
        }
        if let Some(default_rule) = built_in_by_id.get(trimmed_id) {
            let subfolder = rule
                .subfolder
                .as_deref()
                .map(|sub| normalize_category_subfolder(sub, &default_rule.subfolder))
                .unwrap_or_else(|| default_rule.subfolder.clone());
            let directory_override = rule
                .directory_override
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            let extensions = if trimmed_id == DownloadCategory::OTHER {
                Vec::new()
            } else if let Some(raw_exts) = rule.extensions.as_deref() {
                normalize_dedup_extensions(raw_exts)
            } else {
                default_rule.extensions.clone()
            };
            seen_ids.insert(id_lower);
            provided_built_ins.insert(
                default_rule.id.clone(),
                DownloadCategoryRule {
                    id: default_rule.id.clone(),
                    name: String::new(),
                    is_built_in: true,
                    extensions,
                    subfolder,
                    directory_override,
                    icon: sanitize_category_icon(&rule.icon, &default_rule.icon),
                    color: sanitize_category_color(&rule.color, &default_rule.color),
                },
            );
        } else if custom_rules.len() < MAX_CUSTOM_CATEGORIES
            && !built_in_ids_lower.contains(&id_lower)
            && is_valid_custom_category_id(trimmed_id)
        {
            let name = normalize_category_name(&rule.name);
            if name.is_empty() {
                continue;
            }
            let fallback_subfolder = sanitize_category_subfolder_suggestion(&name);
            let subfolder = rule
                .subfolder
                .as_deref()
                .map(|sub| normalize_category_subfolder(sub, &fallback_subfolder))
                .unwrap_or(fallback_subfolder);
            let directory_override = rule
                .directory_override
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            let extensions = rule
                .extensions
                .as_deref()
                .map(normalize_dedup_extensions)
                .unwrap_or_default();
            seen_ids.insert(id_lower);
            custom_rules.push(DownloadCategoryRule {
                id: trimmed_id.to_string(),
                name,
                is_built_in: false,
                extensions,
                subfolder,
                directory_override,
                icon: sanitize_category_icon(&rule.icon, "folder"),
                color: sanitize_category_color(&rule.color, "sky"),
            });
        }
    }

    // Deduplicate extensions globally, preferring custom rules over built-ins when
    // hand-edited JSON contains conflicting entries.
    let mut claimed_extensions = HashSet::new();
    for rule in &mut custom_rules {
        rule.extensions
            .retain(|ext| claimed_extensions.insert(ext.clone()));
    }

    let mut result = Vec::with_capacity(defaults.len() + custom_rules.len());
    let mut other_rule: Option<DownloadCategoryRule> = None;

    for default_rule in defaults {
        let mut rule = provided_built_ins.remove(&default_rule.id).unwrap_or_else(|| {
            let mut fallback = default_rule.clone();
            if let Some(sub) = legacy_subfolders.get(&default_rule.id) {
                fallback.subfolder = normalize_category_subfolder(sub, &default_rule.subfolder);
            }
            if let Some(override_path) = legacy_overrides
                .get(&default_rule.id)
                .map(|value| value.trim())
                .filter(|value| !value.is_empty())
            {
                fallback.directory_override = Some(override_path.to_string());
            }
            fallback
        });
        if rule.id == DownloadCategory::OTHER {
            rule.extensions.clear();
            other_rule = Some(rule);
        } else {
            rule.extensions
                .retain(|ext| claimed_extensions.insert(ext.clone()));
            result.push(rule);
        }
    }

    result.extend(custom_rules);
    if let Some(other) = other_rule {
        result.push(other);
    }
    result
}

pub fn sanitize_download_categories(
    raw_rules: &[DownloadCategoryRule],
    legacy_subfolders: &HashMap<String, String>,
    legacy_overrides: &HashMap<String, String>,
) -> Vec<DownloadCategoryRule> {
    let raw: Vec<RawDownloadCategoryRule> = raw_rules
        .iter()
        .map(|rule| RawDownloadCategoryRule {
            id: rule.id.clone(),
            name: rule.name.clone(),
            extensions: Some(rule.extensions.clone()),
            subfolder: Some(rule.subfolder.clone()),
            directory_override: rule.directory_override.clone(),
            icon: rule.icon.clone(),
            color: rule.color.clone(),
        })
        .collect();
    sanitize_raw_download_categories(&raw, legacy_subfolders, legacy_overrides)
}

fn project_category_maps(
    categories: &[DownloadCategoryRule],
) -> (HashMap<String, String>, HashMap<String, String>) {
    let mut subfolders = HashMap::with_capacity(categories.len());
    let mut overrides = HashMap::new();
    for category in categories {
        subfolders.insert(category.id.clone(), category.subfolder.clone());
        if let Some(override_path) = category
            .directory_override
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            overrides.insert(category.id.clone(), override_path.to_string());
        }
    }
    (subfolders, overrides)
}

pub fn resolve_category_destination_path(settings: &PersistedSettings, category_id: &str) -> String {
    let base = settings.base_download_folder.trim();
    let base = if base.is_empty() { "~/Downloads" } else { base };
    if !settings.category_subfolders_enabled {
        return base.to_string();
    }

    let matched = settings
        .download_categories
        .iter()
        .find(|rule| rule.id == category_id)
        .or_else(|| {
            settings
                .download_categories
                .iter()
                .find(|rule| rule.id == DownloadCategory::OTHER)
        });

    if let Some(rule) = matched {
        if let Some(override_path) = rule
            .directory_override
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return override_path.to_string();
        }
        let subfolder = rule.subfolder.trim();
        if subfolder.is_empty() {
            return base.to_string();
        }
        return join_relative_subfolder(base, subfolder);
    }

    if let Some(override_path) = settings
        .category_directory_overrides
        .get(category_id)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
    {
        return override_path.to_string();
    }
    let subfolder = settings
        .category_subfolders
        .get(category_id)
        .map(|value| value.trim())
        .unwrap_or(category_id);
    if subfolder.is_empty() {
        base.to_string()
    } else {
        join_relative_subfolder(base, subfolder)
    }
}

fn join_relative_subfolder(base: &str, subfolder: &str) -> String {
    let mut path = std::path::PathBuf::from(base);
    for segment in subfolder.split(['/', '\\']).filter(|s| !s.is_empty()) {
        path.push(segment);
    }
    path.to_string_lossy().to_string()
}

fn migrate_visibility_settings(state: &mut Value) -> Result<(), String> {
    let state = state
        .as_object_mut()
        .ok_or_else(|| "persisted settings state must be an object".to_string())?;
    if !state.contains_key("macOsVisibilityMode") {
        let show_menu_bar = state
            .get("showMenuBarIcon")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let hide_when_closed = state
            .get("hideDockIconWhenClosed")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let derived = if !show_menu_bar && !hide_when_closed {
            "dock"
        } else {
            "both"
        };
        state.insert(
            "macOsVisibilityMode".to_string(),
            Value::String(derived.to_string()),
        );
    }
    Ok(())
}

fn default_category_subfolders() -> HashMap<String, String> {
    [
        ("Musics", "Musics"),
        ("Movies", "Movies"),
        ("Compressed", "Compressed"),
        ("Documents", "Documents"),
        ("Pictures", "Pictures"),
        ("Applications", "Applications"),
        ("Torrents", "Torrents"),
        ("Other", "Other"),
    ]
    .into_iter()
    .map(|(category, folder)| (category.to_string(), folder.to_string()))
    .collect()
}

fn parse_persisted_download_categories(value: Option<&Value>) -> Vec<RawDownloadCategoryRule> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut parsed = Vec::with_capacity(items.len());
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(id) = obj.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let extensions = obj
            .get("extensions")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            });
        let subfolder = obj
            .get("subfolder")
            .and_then(Value::as_str)
            .map(str::to_string);
        let directory_override = obj
            .get("directoryOverride")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let icon = obj
            .get("icon")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let color = obj
            .get("color")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        parsed.push(RawDownloadCategoryRule {
            id: id.to_string(),
            name,
            extensions,
            subfolder,
            directory_override,
            icon,
            color,
        });
    }
    parsed
}

pub(crate) fn is_windows_reserved_segment(segment: &str) -> bool {
    let stem = segment
        .split('.')
        .next()
        .unwrap_or(segment)
        .trim_end()
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "CLOCK$"
            | "CONIN$"
            | "CONOUT$"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "COM¹"
            | "COM²"
            | "COM³"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
            | "LPT¹"
            | "LPT²"
            | "LPT³"
    )
}

pub(crate) fn is_valid_category_subfolder_segment(segment: &str) -> bool {
    if segment.is_empty() || segment == "." || segment == ".." {
        return false;
    }
    if segment.ends_with('.') || segment.ends_with(char::is_whitespace) || segment.starts_with(char::is_whitespace) {
        return false;
    }
    !segment
        .chars()
        .any(|ch| ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'))
}

fn sanitize_category_subfolder_suggestion(name: &str) -> String {
    let replaced: String = name
        .trim()
        .chars()
        .map(|ch| {
            if ch.is_control()
                || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            {
                '-'
            } else {
                ch
            }
        })
        .collect();
    let collapsed = replaced
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let cleaned = collapsed.trim_matches(|ch: char| ch == ' ' || ch == '.' || ch == '-');
    if cleaned.is_empty() {
        return "Custom".to_string();
    }
    let normalized = normalize_category_subfolder(cleaned, "Custom");
    if normalized.is_empty() {
        "Custom".to_string()
    } else {
        normalized
    }
}

fn normalize_category_subfolder(value: &str, fallback: &str) -> String {
    if value.trim().is_empty() {
        return String::new();
    }

    let parts = value
        .split(['/', '\\'])
        .filter_map(|raw_part| {
            let cleaned: String = raw_part
                .chars()
                .filter(|ch| !ch.is_control())
                .collect();
            let part = cleaned
                .trim()
                .trim_end_matches(|ch: char| ch == '.' || ch.is_whitespace())
                .trim();
            if part.is_empty()
                || part == "."
                || part == ".."
                || part
                    .chars()
                    .any(|ch| matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
            {
                return None;
            }
            if is_windows_reserved_segment(part) {
                Some(format!("category-{part}"))
            } else {
                Some(part.to_string())
            }
        })
        .collect::<Vec<_>>();
    if parts.is_empty() {
        fallback.to_string()
    } else {
        parts.join("/")
    }
}

fn migrate_location_settings(state: &mut Value) -> Result<(), String> {
    let state = state
        .as_object_mut()
        .ok_or_else(|| "persisted settings state must be an object".to_string())?;
    let base = state
        .get("baseDownloadFolder")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            state
                .get("defaultDownloadPath")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
        })
        .unwrap_or("~/Downloads")
        .to_string();

    let mut subfolders = default_category_subfolders();
    if let Some(persisted) = state.get("categorySubfolders").and_then(Value::as_object) {
        for (category, value) in persisted {
            if let Some(folder) = value.as_str() {
                let fallback = subfolders
                    .get(category)
                    .cloned()
                    .unwrap_or_else(|| category.clone());
                subfolders.insert(
                    category.clone(),
                    normalize_category_subfolder(folder, &fallback),
                );
            }
        }
    }

    let mut overrides = state
        .get("categoryDirectoryOverrides")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(legacy) = state.get("downloadDirectories").and_then(Value::as_object) {
        let aliases = [
            ("Musics", "Audio"),
            ("Movies", "Video"),
            ("Compressed", "Archives"),
            ("Documents", "Documents"),
            ("Pictures", "Images"),
            ("Applications", "Apps"),
            ("Torrents", "Torrents"),
            ("Other", "Other"),
        ];
        for (category, alias) in aliases {
            if overrides.contains_key(category) {
                continue;
            }
            let Some(path) = legacy
                .get(category)
                .or_else(|| legacy.get(alias))
                .and_then(Value::as_str)
                .filter(|path| !path.trim().is_empty())
            else {
                continue;
            };
            let subfolder = subfolders
                .get(category)
                .map(String::as_str)
                .unwrap_or(category);
            if normalize_location_path(path) != derived_location_path(&base, subfolder) {
                overrides.insert(category.to_string(), Value::String(path.to_string()));
            }
        }
    }

    let override_strings: HashMap<String, String> = overrides
        .iter()
        .filter_map(|(key, value)| {
            value
                .as_str()
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .map(|path| (key.clone(), path.to_string()))
        })
        .collect();

    let raw_categories = parse_persisted_download_categories(state.get("downloadCategories"));
    let categories =
        sanitize_raw_download_categories(&raw_categories, &subfolders, &override_strings);
    let (projected_subfolders, projected_overrides) = project_category_maps(&categories);

    state.insert("baseDownloadFolder".to_string(), Value::String(base));
    state
        .entry("categorySubfoldersEnabled".to_string())
        .or_insert(Value::Bool(true));
    state.insert(
        "downloadCategories".to_string(),
        serde_json::to_value(&categories)
            .map_err(|error| format!("failed to migrate download categories: {error}"))?,
    );
    state.insert(
        "categorySubfolders".to_string(),
        serde_json::to_value(projected_subfolders)
            .map_err(|error| format!("failed to migrate category subfolders: {error}"))?,
    );
    state.insert(
        "categoryDirectoryOverrides".to_string(),
        serde_json::to_value(projected_overrides)
            .map_err(|error| format!("failed to migrate category overrides: {error}"))?,
    );
    state.remove("defaultDownloadPath");
    state.remove("downloadDirectories");
    Ok(())
}

fn normalize_location_path(path: &str) -> String {
    path.replace('\\', "/").trim_end_matches('/').to_string()
}

fn derived_location_path(base: &str, subfolder: &str) -> String {
    let base = normalize_location_path(base);
    let subfolder = subfolder.trim_matches(|character| character == '/' || character == '\\');
    if subfolder.is_empty() {
        base
    } else {
        format!("{base}/{subfolder}")
    }
}

pub(crate) fn default_settings() -> PersistedSettings {
    PersistedSettings {
        theme: Theme::System,
        font_family: FontFamily::System,
        window_control_style: WindowControlStyle::Auto,
        calendar_preference: CalendarPreference::Gregorian,
        language: "system".to_string(),
        base_download_folder: "~/Downloads".to_string(),
        category_subfolders_enabled: true,
        category_subfolders: default_category_subfolders(),
        category_directory_overrides: HashMap::new(),
        download_categories: default_download_categories(),
        approved_download_roots: Vec::new(),
        max_concurrent_downloads: 3,
        global_speed_limit: String::new(),
        torrent_overall_upload_limit: String::new(),
        speed_limit_preset_values: vec![1.0, 5.0, 10.0],
        logs_enabled: false,
        is_sidebar_visible: true,
        is_folders_collapsed: false,
        main_window_size: None,
        sidebar_position: "auto".to_string(),
        active_settings_tab: SettingsTab::Downloads,
        scheduler: SchedulerSettings {
            enabled: false,
            start_time: "00:00".to_string(),
            stop_time_enabled: false,
            stop_time: "08:00".to_string(),
            everyday: true,
            selected_days: vec![0, 1, 2, 3, 4, 5, 6],
            selected_queue_ids: vec!["00000000-0000-0000-0000-000000000001".to_string()],
            post_queue_action: PostQueueAction::None,
        },
        scheduler_running: false,
        scheduler_active_download_ids: Vec::new(),
        scheduler_last_start_key: String::new(),
        scheduler_triggered_start_key: None,
        scheduler_last_stop_key: String::new(),
        scheduler_active_run_snapshot: None,
        scheduler_suppressed_start_key: None,
        last_custom_speed_limit_ki_b: 1024,
        last_custom_speed_limit_unit: "MB/s".to_string(),
        per_server_connections: 16,
        max_automatic_retries: 3,
        minimum_normal_download_speed_ki_b: 0,
        retry_not_found_errors: false,
        adaptive_mirror_selection: false,
        show_notifications: true,
        play_completion_sound: false,
        auto_add_clipboard_links: false,
        auto_start_downloads: false,
        app_font_size: AppFontSize::Standard,
        list_row_density: ListRowDensity::Standard,
        show_dock_badge: true,
        show_menu_bar_icon: true,
        hide_dock_icon_when_closed: false,
        mac_os_visibility_mode: MacOsVisibilityMode::Both,
        proxy_mode: ProxyMode::None,
        proxy_host: String::new(),
        proxy_port: 8080,
        proxy_bypass: String::new(),
        torrent_enable_dht: true,
        torrent_enable_dht6: true,
        torrent_enable_pex: true,
        torrent_enable_lpd: true,
        torrent_max_open_files: crate::queue::DEFAULT_TORRENT_MAX_OPEN_FILES,
        torrent_dht_message_timeout: crate::queue::DEFAULT_TORRENT_DHT_MESSAGE_TIMEOUT,
        torrent_separate_seed_slots: true,
        torrent_max_concurrent_seeds: crate::queue::DEFAULT_TORRENT_MAX_CONCURRENT_SEEDS,
        torrent_ipv6_enabled: true,
        torrent_listen_port: String::new(),
        torrent_dht_listen_port: String::new(),
        torrent_external_ip: String::new(),
        torrent_dht_entry_point: String::new(),
        torrent_dht_entry_point6: String::new(),
        torrent_dht_listen_addr6: String::new(),
        torrent_lpd_interface: String::new(),
        torrent_peer_id_prefix: String::new(),
        torrent_peer_agent: String::new(),
        torrent_bind_address: String::new(),
        aria2_disk_cache: crate::queue::DEFAULT_ARIA2_DISK_CACHE.to_string(),
        custom_user_agent: String::new(),
        ask_where_to_save_each_file: false,
        remember_last_used_download_directory: false,
        prevents_sleep_while_downloading: true,
        prevents_display_sleep_while_downloading: false,
        media_cookie_source: MediaCookieSource::default(),
        media_cookie_browser_profiles: HashMap::new(),
        media_cookie_file: String::new(),
        media_defaults: crate::media_options::MediaDefaults::default(),
        external_handoff_api_enabled: false,
        site_logins: Vec::new(),
        auto_check_updates: true,
        keychain_access_granted: false,
    }
}

#[cfg(test)]
mod tests {
    use crate::ipc::{FontFamily, WindowControlStyle};
    use super::{
        canonicalize_torrent_network_setting, canonicalize_torrent_network_settings,
        decode_stored_settings, default_settings,
        preserve_portable_pairing_token, preserve_scheduler_runtime_keys,
        torrent_startup_settings,
    };
    use serde_json::{json, Value};

    #[test]
    fn disabling_scheduler_retires_the_prior_stop_across_reenable_and_restart() {
        let existing = json!({"state": {
            "schedulerLastStartKey": "2026-06-22-start",
            "schedulerTriggeredStartKey": "2026-06-22-start",
            "schedulerActiveRunSnapshot": {"startKey":"2026-06-22-start","stopKey":"2026-06-23-stop"}
        }}).to_string();
        let save = |old: &str, enabled| {
            let data = json!({"state":{"scheduler":{"enabled":enabled}}}).to_string();
            preserve_scheduler_runtime_keys(Some(old), &data).unwrap()
        };
        let result: Value = serde_json::from_str(&save(&save(&existing, false), true)).unwrap();
        let state = &result["state"];
        assert!(state.get("schedulerTriggeredStartKey").is_none());
        assert_eq!(state["schedulerActiveRunSnapshot"]["startKey"], "2026-06-22-start");
        assert!(state["schedulerActiveRunSnapshot"]["stopKey"].is_null());
    }

    #[test]
    fn editing_schedule_or_ending_run_retires_stale_stop_snapshot() {
        let existing = json!({"state": {
            "scheduler": {
                "enabled": true,
                "startTime": "08:00",
                "stopTimeEnabled": true,
                "stopTime": "18:00",
                "everyday": true,
                "selectedDays": [],
                "selectedQueueIds": ["q1"]
            },
            "schedulerRunning": true,
            "schedulerLastStartKey": "2026-06-22@08:00-start",
            "schedulerTriggeredStartKey": "2026-06-22@08:00-start",
            "schedulerActiveRunSnapshot": {
                "startKey": "2026-06-22@08:00-start",
                "stopKey": "2026-06-22@18:00-stop",
                "stopMinute": 1080
            },
            "schedulerSuppressedStartKey": "2026-06-22@08:00-start"
        }}).to_string();

        // Editing startTime/stopTime retires the captured stop snapshot while keeping startKey.
        let edited = json!({"state": {
            "scheduler": {
                "enabled": true,
                "startTime": "10:00",
                "stopTimeEnabled": true,
                "stopTime": "12:00",
                "everyday": true,
                "selectedDays": [],
                "selectedQueueIds": ["q1"]
            },
            "schedulerRunning": true
        }}).to_string();
        let edited_result: Value =
            serde_json::from_str(&preserve_scheduler_runtime_keys(Some(&existing), &edited).unwrap())
                .unwrap();
        assert!(edited_result["state"].get("schedulerTriggeredStartKey").is_none());
        assert_eq!(
            edited_result["state"]["schedulerActiveRunSnapshot"]["startKey"],
            "2026-06-22@08:00-start"
        );
        assert!(edited_result["state"]["schedulerActiveRunSnapshot"]["stopKey"].is_null());
        assert_eq!(
            edited_result["state"]["schedulerSuppressedStartKey"],
            "2026-06-22@08:00-start"
        );

        // Editing stopTime/selectedQueueIds while startTime is unchanged and
        // schedulerRunning is true recomputes the active run's stop snapshot
        // instead of disabling stop time for the rest of the day.
        let edited_stop_only = json!({"state": {
            "scheduler": {
                "enabled": true,
                "startTime": "08:00",
                "stopTimeEnabled": true,
                "stopTime": "12:00",
                "everyday": true,
                "selectedDays": [],
                "selectedQueueIds": ["q1", "q2"]
            },
            "schedulerRunning": true
        }}).to_string();
        let edited_stop_result: Value = serde_json::from_str(
            &preserve_scheduler_runtime_keys(Some(&existing), &edited_stop_only).unwrap(),
        )
        .unwrap();
        assert_eq!(
            edited_stop_result["state"]["schedulerTriggeredStartKey"],
            "2026-06-22@08:00-start"
        );
        assert_eq!(
            edited_stop_result["state"]["schedulerActiveRunSnapshot"]["stopKey"],
            "2026-06-22@12:00-stop"
        );
        assert_eq!(
            edited_stop_result["state"]["schedulerActiveRunSnapshot"]["stopMinute"],
            720
        );

        // Transitioning schedulerRunning true -> false retires the finished
        // run's stop snapshot while preserving `schedulerTriggeredStartKey` so
        // an in-flight `ack_schedule_trigger` still matches.
        let ended = json!({"state": {
            "scheduler": {
                "enabled": true,
                "startTime": "08:00",
                "stopTimeEnabled": true,
                "stopTime": "18:00",
                "everyday": true,
                "selectedDays": [],
                "selectedQueueIds": ["q1"]
            },
            "schedulerRunning": false
        }}).to_string();
        let ended_result: Value =
            serde_json::from_str(&preserve_scheduler_runtime_keys(Some(&existing), &ended).unwrap())
                .unwrap();
        assert!(ended_result["state"]["schedulerActiveRunSnapshot"]["stopKey"].is_null());
        assert_eq!(
            ended_result["state"]["schedulerTriggeredStartKey"],
            "2026-06-22@08:00-start"
        );
    }

    #[test]
    fn frontend_settings_save_preserves_backend_scheduler_keys() {
        let existing = json!({
            "state": {
                "schedulerLastStartKey": "2026-06-22-start",
                "schedulerTriggeredStartKey": "2026-06-22-start",
                "schedulerLastStopKey": "2026-06-22-stop",
                "schedulerActiveRunSnapshot": {
                    "startKey": "2026-06-23-start",
                    "stopKey": "2026-06-24-stop",
                    "stopMinute": 360
                }
            },
            "version": 3
        })
        .to_string();
        let incoming = json!({
            "state": {
                "schedulerLastStartKey": "",
                "schedulerTriggeredStartKey": "",
                "schedulerLastStopKey": "",
                "theme": "system"
            },
            "version": 3
        })
        .to_string();

        let merged = preserve_scheduler_runtime_keys(Some(&existing), &incoming).unwrap();
        let merged: Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(merged["state"]["schedulerLastStartKey"], "2026-06-22-start");
        assert_eq!(
            merged["state"]["schedulerTriggeredStartKey"],
            "2026-06-22-start"
        );
        assert_eq!(merged["state"]["schedulerLastStopKey"], "2026-06-22-stop");
        assert_eq!(
            merged["state"]["schedulerActiveRunSnapshot"]["stopKey"],
            "2026-06-24-stop"
        );
    }

    #[test]
    fn legacy_settings_hydrate_browser_cookie_profiles_as_empty_and_sanitize_invalid_entries() {
        let legacy = json!({
            "state": {
                "mediaCookieSource": "opera"
            }
        });
        let settings = decode_stored_settings(&Value::String(legacy.to_string())).unwrap();
        assert!(settings.media_cookie_browser_profiles.is_empty());

        let malformed = json!({
            "state": {
                "mediaCookieSource": "opera",
                "mediaCookieBrowserProfiles": {
                    "opera": "  C:\\Users\\Nima\\Opera GX  ",
                    "chrome": "   ",
                    "none": "ignored",
                    "unknown-browser": "ignored",
                    "firefox": 42
                }
            }
        });
        let settings = decode_stored_settings(&Value::String(malformed.to_string())).unwrap();
        assert_eq!(
            settings.media_cookie_browser_profiles,
            [(
                "opera".to_string(),
                "C:\\Users\\Nima\\Opera GX".to_string()
            )]
            .into_iter()
            .collect()
        );
    }

    #[test]
    fn decodes_zustand_envelope_and_preserves_non_default_startup_settings() {
        let stored = json!({
            "state": {
                "maxConcurrentDownloads": 7,
                "globalSpeedLimit": "2M",
                "torrentOverallUploadLimit": "1.5M",
                "sidebarPosition": "right",
                "scheduler": {
                    "enabled": true,
                    "startTime": "06:30",
                    "stopTimeEnabled": true,
                    "stopTime": "23:15",
                    "everyday": false,
                    "selectedDays": [1, 3, 5],
                    "postQueueAction": "sleep"
                }
            },
            "version": 0
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.max_concurrent_downloads, 7);
        assert_eq!(settings.global_speed_limit, "2M");
        assert_eq!(settings.torrent_overall_upload_limit, "1.5M");
        assert_eq!(settings.sidebar_position, "right");
        assert_eq!(settings.speed_limit_preset_values, vec![1.0, 5.0, 10.0]);
        assert!(!settings.logs_enabled);
        assert!(settings.scheduler.enabled);
        assert_eq!(settings.scheduler.start_time, "06:30");
        assert_eq!(settings.scheduler.selected_days, vec![1, 3, 5]);
        assert_eq!(
            settings.scheduler.selected_queue_ids,
            vec!["00000000-0000-0000-0000-000000000001"]
        );
        assert_eq!(settings.base_download_folder, "~/Downloads");
        assert!(settings.category_subfolders_enabled);
    }

    #[test]
    fn decodes_legacy_top_level_settings() {
        let stored = json!({
            "maxConcurrentDownloads": 5,
            "globalSpeedLimit": "512K"
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.max_concurrent_downloads, 5);
        assert_eq!(settings.global_speed_limit, "512K");
        assert!(settings.torrent_overall_upload_limit.is_empty());
        assert_eq!(settings.last_custom_speed_limit_unit, "MB/s");
        assert_eq!(settings.speed_limit_preset_values, vec![1.0, 5.0, 10.0]);
        assert!(!settings.logs_enabled);
        assert!(!settings.scheduler.enabled);
    }

    #[test]
    fn decodes_persisted_log_opt_in() {
        let stored = json!({
            "state": {
                "speedLimitPresetValues": [1, 2.5, 8],
                "logsEnabled": true
            },
            "version": 3
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.speed_limit_preset_values, vec![1.0, 2.5, 8.0]);
        assert!(settings.logs_enabled);
        assert!(!settings.scheduler.enabled);
        assert!(settings.global_speed_limit.is_empty());
        assert!(settings.torrent_overall_upload_limit.is_empty());
    }

    #[test]
    fn normalizes_invalid_torrent_overall_upload_limit_to_unlimited() {
        let stored = json!({
            "state": {
                "torrentOverallUploadLimit": "not-a-rate"
            }
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert!(settings.torrent_overall_upload_limit.is_empty());
    }

    #[test]
    fn normalizes_invalid_global_speed_limit_to_unlimited() {
        let stored = json!({
            "state": {
                "globalSpeedLimit": "not-a-rate"
            }
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert!(settings.global_speed_limit.is_empty());
    }

    #[test]
    fn migrates_legacy_location_settings_and_preserves_custom_overrides() {
        let stored = json!({
            "state": {
                "defaultDownloadPath": "/Users/test/Downloads",
                "downloadDirectories": {
                    "Movies": "/Users/test/Downloads/Movies",
                    "Documents": "/Volumes/Archive/Documents"
                }
            },
            "version": 1
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.base_download_folder, "/Users/test/Downloads");
        assert_eq!(settings.category_subfolders["Movies"], "Movies");
        assert_eq!(settings.category_subfolders["Torrents"], "Torrents");
        assert!(!settings.category_directory_overrides.contains_key("Movies"));
        assert_eq!(
            settings.category_directory_overrides["Documents"],
            "/Volumes/Archive/Documents"
        );
    }

    #[test]
    fn normalizes_category_subfolders_as_relative_paths() {
        let stored = json!({
            "state": {
                "baseDownloadFolder": "/Users/test/Downloads",
                "categorySubfolders": {
                    "Movies": "../Media/./Movies",
                    "Documents": "../../"
                }
            },
            "version": 2
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.category_subfolders["Movies"], "Media/Movies");
        assert_eq!(settings.category_subfolders["Documents"], "Documents");
    }

    #[test]
    fn preserves_empty_category_subfolder_as_base_folder() {
        let stored = json!({
            "state": {
                "baseDownloadFolder": "/Users/test/Downloads",
                "categorySubfolders": {
                    "Movies": ""
                }
            },
            "version": 3
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.category_subfolders["Movies"], "");
        assert_eq!(settings.category_subfolders["Documents"], "Documents");
    }

    #[test]
    fn decodes_disabled_category_subfolders() {
        let stored = json!({
            "state": {
                "baseDownloadFolder": "/Users/test/Downloads",
                "categorySubfoldersEnabled": false,
                "categorySubfolders": {
                    "Movies": "Movies"
                }
            },
            "version": 3
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert!(!settings.category_subfolders_enabled);
        assert_eq!(settings.category_subfolders["Movies"], "Movies");
    }

    #[test]
    fn replaces_zero_concurrency_with_the_safe_default() {
        let stored = json!({"state": {"maxConcurrentDownloads": 0}, "version": 0});

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.max_concurrent_downloads, 3);
    }

    #[test]
    fn invalid_sidebar_position_uses_automatic_layout() {
        let stored = json!({
            "state": {"sidebarPosition": "diagonal"},
            "version": 5
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.sidebar_position, "auto");
    }

    #[test]
    fn invalid_font_family_uses_system_font() {
        let stored = json!({
            "state": {"fontFamily": "comic-sans"},
            "version": 5
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert!(matches!(settings.font_family, FontFamily::System));
    }

    #[test]
    fn curated_font_families_are_preserved() {
        for value in ["vazirmatn", "noto-sans-hebrew", "noto-sans-sc", "roboto"] {
            let stored = json!({
                "state": {"fontFamily": value},
                "version": 5
            });

            let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

            assert_eq!(serde_json::to_value(settings.font_family).unwrap(), json!(value));
        }
    }

    #[test]
    fn invalid_window_control_style_uses_automatic_layout() {
        let stored = json!({
            "state": {"windowControlStyle": "neon"},
            "version": 5
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert!(matches!(
            settings.window_control_style,
            WindowControlStyle::Auto
        ));
    }

    #[test]
    fn clamps_out_of_range_download_settings() {
        let stored = json!({
            "state": {
                "maxConcurrentDownloads": 99,
                "perServerConnections": -4,
                "maxAutomaticRetries": 99,
                "minimumNormalDownloadSpeedKiB": 2000000
            },
            "version": 3
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.max_concurrent_downloads, 12);
        assert_eq!(settings.per_server_connections, 1);
        assert_eq!(settings.max_automatic_retries, 10);
        assert_eq!(settings.minimum_normal_download_speed_ki_b, 0);
    }

    #[test]
    fn normal_reliability_defaults_are_migration_safe() {
        let stored = json!({ "state": {}, "version": 5 });
        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.minimum_normal_download_speed_ki_b, 0);
        assert!(!settings.retry_not_found_errors);
        assert!(!settings.adaptive_mirror_selection);
    }

    #[test]
    fn ignores_malformed_setting_types_without_dropping_valid_values() {
        let stored = json!({
            "state": {
                "baseDownloadFolder": "/Users/test/Downloads",
                "maxConcurrentDownloads": "not-a-number",
                "perServerConnections": 5,
                "showNotifications": "yes",
                "torrentEnableDht": "yes",
                "torrentEnableDht6": 1,
                "torrentEnablePex": null,
                "torrentEnableLpd": [],
                "torrentMaxOpenFiles": 0,
                "torrentListenPort": "7000-6999",
                "torrentDhtListenPort": "6881,\n",
                "torrentExternalIp": "not-an-ip",
                "torrentDhtEntryPoint": "bootstrap.example",
                "torrentDhtEntryPoint6": "2001:db8::1:6881",
                "torrentDhtListenAddr6": "127.0.0.1",
                "torrentLpdInterface": "en0\n--bad",
                "torrentPeerIdPrefix": "123456789012345678901",
                "torrentPeerAgent": "agent\nname",
                "theme": "not-a-theme",
                "calendarPreference": "lunar",
                "siteLogins": [{"id": "valid", "urlPattern": "example.com", "username": "user"}, {"id": 3}]
            },
            "version": 3
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.base_download_folder, "/Users/test/Downloads");
        assert_eq!(settings.max_concurrent_downloads, 3);
        assert_eq!(settings.per_server_connections, 5);
        assert!(settings.show_notifications);
        assert!(settings.torrent_enable_dht);
        assert!(settings.torrent_enable_dht6);
        assert!(settings.torrent_enable_pex);
        assert!(settings.torrent_enable_lpd);
        assert_eq!(
            settings.torrent_max_open_files,
            crate::queue::DEFAULT_TORRENT_MAX_OPEN_FILES
        );
        assert_eq!(
            settings.torrent_dht_message_timeout,
            crate::queue::DEFAULT_TORRENT_DHT_MESSAGE_TIMEOUT
        );
        assert!(settings.torrent_listen_port.is_empty());
        assert!(settings.torrent_dht_listen_port.is_empty());
        assert!(settings.torrent_external_ip.is_empty());
        assert!(settings.torrent_dht_entry_point.is_empty());
        assert!(settings.torrent_dht_entry_point6.is_empty());
        assert!(settings.torrent_dht_listen_addr6.is_empty());
        assert!(settings.torrent_lpd_interface.is_empty());
        assert!(settings.torrent_peer_id_prefix.is_empty());
        assert!(settings.torrent_peer_agent.is_empty());
        assert!(matches!(settings.theme, crate::ipc::Theme::System));
        assert!(matches!(
            settings.calendar_preference,
            crate::ipc::CalendarPreference::Gregorian
        ));
        assert_eq!(settings.site_logins.len(), 1);
        assert_eq!(settings.site_logins[0].id, "valid");
    }

    #[test]
    fn malformed_proxy_and_user_agent_values_fall_back_to_safe_defaults() {
        let stored = json!({
            "state": {
                "proxyMode": "custom",
                "proxyHost": 123,
                "proxyPort": 70000,
                "customUserAgent": ["not-a-string"],
                "isSidebarVisible": "yes"
            }
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert!(matches!(settings.proxy_mode, crate::ipc::ProxyMode::Custom));
        assert!(settings.proxy_host.is_empty());
        assert_eq!(settings.proxy_port, 8080);
        assert!(settings.custom_user_agent.is_empty());
        assert!(settings.is_sidebar_visible);
    }

    #[test]
    fn decodes_malformed_speed_and_scheduler_settings_without_error() {
        let stored = json!({
            "state": {
                "minimumNormalDownloadSpeedKiB": "very-fast",
                "lastCustomSpeedLimitKiB": -50,
                "lastCustomSpeedLimitUnit": "TB/s",
                "speedLimitPresetValues": ["not-a-number", -1.0, 0.0],
                "approvedDownloadRoots": 12345,
                "scheduler": {
                    "enabled": "yes",
                    "postQueueAction": "explode",
                    "selectedDays": [99, "monday"],
                    "selectedQueueIds": ["", "  "]
                },
                "schedulerRunning": "active",
                "schedulerActiveDownloadIds": "none"
            },
            "version": 6
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.minimum_normal_download_speed_ki_b, 0);
        assert_eq!(settings.last_custom_speed_limit_ki_b, 1024);
        assert_eq!(settings.last_custom_speed_limit_unit, "MB/s");
        assert_eq!(settings.speed_limit_preset_values, default_settings().speed_limit_preset_values);
        assert_eq!(settings.approved_download_roots, default_settings().approved_download_roots);
        assert!(!settings.scheduler.enabled);
        assert_eq!(settings.scheduler.post_queue_action, crate::ipc::PostQueueAction::None);
        assert_eq!(settings.scheduler.selected_days, default_settings().scheduler.selected_days);
        assert_eq!(settings.scheduler.selected_queue_ids, default_settings().scheduler.selected_queue_ids);
        assert!(!settings.scheduler_running);
        assert!(settings.scheduler_active_download_ids.is_empty());
    }

    #[test]
    fn filters_empty_scheduler_active_download_ids() {
        let stored = json!({
            "state": {
                "schedulerRunning": true,
                "schedulerActiveDownloadIds": ["", "  ", "download-1", 42]
            }
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(
            settings.scheduler_active_download_ids,
            vec!["download-1".to_string()]
        );
        assert!(settings.scheduler_running);
    }

    #[test]
    fn does_not_restore_a_running_scheduler_without_active_download_ids() {
        let stored = json!({
            "state": {
                "schedulerRunning": true,
                "schedulerActiveDownloadIds": ["", "  ", 42]
            }
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert!(!settings.scheduler_running);
        assert!(settings.scheduler_active_download_ids.is_empty());
    }

    #[test]
    fn preserves_valid_torrent_network_settings() {
        let stored = json!({
            "state": {
                "torrentListenPort": " 6881-6999 ",
                "torrentDhtListenPort": "6881",
                "torrentExternalIp": "203.0.113.7",
                "torrentDhtEntryPoint": "Bootstrap.Example:6881",
                "torrentDhtEntryPoint6": "[2001:db8::1]:6881",
                "torrentDhtListenAddr6": "2001:db8::2",
                "torrentLpdInterface": "en0",
                "torrentPeerIdPrefix": "-FL-1-3-1-",
                "torrentPeerAgent": "Firelink/1.3.1"
            }
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.torrent_listen_port, "6881-6999");
        assert_eq!(settings.torrent_dht_listen_port, "6881");
        assert_eq!(settings.torrent_external_ip, "203.0.113.7");
        assert_eq!(settings.torrent_dht_entry_point, "bootstrap.example:6881");
        assert_eq!(settings.torrent_dht_entry_point6, "[2001:db8::1]:6881");
        assert_eq!(settings.torrent_dht_listen_addr6, "2001:db8::2");
        assert_eq!(settings.torrent_lpd_interface, "en0");
        assert_eq!(settings.torrent_peer_id_prefix, "-FL-1-3-1-");
        assert_eq!(settings.torrent_peer_agent, "Firelink/1.3.1");
    }

    #[test]
    fn canonicalizes_torrent_network_settings_for_frontend_hydration() {
        let stored = json!({
            "state": {
                "torrentListenPort": " 6881-6999 ",
                "torrentExternalIp": "not-an-ip",
                "torrentPeerIdPrefix": "123456789012345678901",
                "torrentPeerAgent": " Firelink/1.3.1 ",
                "torrentDhtMessageTimeout": 601,
                "torrentMaxConcurrentSeeds": 65,
                "torrentSeparateSeedSlots": "yes",
                "proxyPort": 70000,
                "proxyHost": 123,
                "customUserAgent": ["not-a-string"]
            },
            "version": 6
        });

        let canonical = canonicalize_torrent_network_settings(&stored.to_string()).unwrap();
        let canonical: Value = serde_json::from_str(&canonical).unwrap();
        assert_eq!(canonical["state"]["torrentListenPort"], "6881-6999");
        assert_eq!(canonical["state"]["torrentExternalIp"], "");
        assert_eq!(canonical["state"]["torrentPeerIdPrefix"], "");
        assert_eq!(canonical["state"]["torrentPeerAgent"], "Firelink/1.3.1");
        assert_eq!(
            canonical["state"]["torrentDhtMessageTimeout"],
            crate::queue::DEFAULT_TORRENT_DHT_MESSAGE_TIMEOUT
        );
        assert_eq!(
            canonical["state"]["torrentMaxConcurrentSeeds"],
            crate::queue::DEFAULT_TORRENT_MAX_CONCURRENT_SEEDS
        );
        assert_eq!(canonical["state"]["torrentSeparateSeedSlots"], true);
        assert!(canonical["state"].get("proxyPort").is_none());
        assert!(canonical["state"].get("proxyHost").is_none());
        assert!(canonical["state"].get("customUserAgent").is_none());
    }

    #[test]
    fn canonicalizes_individual_torrent_network_inputs_with_shared_rules() {
        assert_eq!(
            canonicalize_torrent_network_setting("torrentListenPort", " 6881-6999 ").unwrap(),
            "6881-6999"
        );
        assert_eq!(
            canonicalize_torrent_network_setting("torrentDhtEntryPoint6", "[2001:db8::1]:6881")
                .unwrap(),
            "[2001:db8::1]:6881"
        );
        assert_eq!(
            canonicalize_torrent_network_setting("aria2DiskCache", " 256m ").unwrap(),
            "256M"
        );
        assert_eq!(
            canonicalize_torrent_network_setting("torrentBindAddress", " ").unwrap(),
            ""
        );
        assert!(canonicalize_torrent_network_setting("torrentListenPort", "61").is_err());
        assert!(canonicalize_torrent_network_setting("unknown", "value").is_err());
    }

    #[test]
    fn rejects_ipv6_bind_address_when_transport_is_disabled() {
        let stored = json!({
            "state": {
                "torrentIpv6Enabled": false,
                "torrentBindAddress": "2001:db8::10"
            }
        });

        let error = canonicalize_torrent_network_settings(&stored.to_string())
            .expect_err("IPv6 bind must not be accepted with IPv6 transport disabled");
        assert!(error.contains("IPv6 Torrent bind address"));
    }

    #[test]
    fn startup_settings_revalidate_values_at_the_aria2_boundary() {
        let stored = json!({
            "state": {
                "torrentListenPort": "not-a-port",
                "torrentPeerIdPrefix": "123456789012345678901",
                "torrentPeerAgent": "Firelink/1.3.1"
            }
        });
        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();
        let startup = torrent_startup_settings(Some(&settings));
        assert!(startup.listen_port.is_empty());
        assert!(startup.peer_id_prefix.is_empty());
        assert_eq!(startup.peer_agent, "Firelink/1.3.1");
        assert_eq!(
            startup.dht_message_timeout,
            crate::queue::DEFAULT_TORRENT_DHT_MESSAGE_TIMEOUT
        );
    }

    #[test]
    fn opt_in_defaults_match_the_frontend_defaults() {
        assert!(!default_settings().play_completion_sound);
        assert!(!default_settings().auto_add_clipboard_links);
        assert!(!default_settings().auto_start_downloads);
        assert!(!default_settings().hide_dock_icon_when_closed);
        assert!(default_settings().torrent_separate_seed_slots);
        assert_eq!(
            default_settings().torrent_max_concurrent_seeds,
            crate::queue::DEFAULT_TORRENT_MAX_CONCURRENT_SEEDS
        );
    }

    #[test]
    fn hide_dock_icon_when_closed_round_trips_and_sanitizes_malformed_values() {
        let enabled = decode_stored_settings(&Value::String(
            json!({ "state": { "hideDockIconWhenClosed": true }, "version": 6 }).to_string(),
        ))
        .unwrap();
        assert!(enabled.hide_dock_icon_when_closed);

        let malformed = decode_stored_settings(&Value::String(
            json!({ "state": { "hideDockIconWhenClosed": "always" }, "version": 6 }).to_string(),
        ))
        .unwrap();
        assert!(!malformed.hide_dock_icon_when_closed);
    }

    #[test]
    fn auto_start_downloads_round_trips_and_sanitizes_malformed_values() {
        let enabled = decode_stored_settings(&Value::String(
            json!({ "state": { "autoStartDownloads": true }, "version": 6 }).to_string(),
        ))
        .unwrap();
        assert!(enabled.auto_start_downloads);

        let malformed = decode_stored_settings(&Value::String(
            json!({ "state": { "autoStartDownloads": "yes" }, "version": 6 }).to_string(),
        ))
        .unwrap();
        assert!(!malformed.auto_start_downloads);
    }

    #[test]
    fn does_not_remember_last_used_download_directory_by_default() {
        assert!(!default_settings().remember_last_used_download_directory);
    }

    #[test]
    fn legacy_settings_without_geometry_use_no_persisted_size() {
        let settings = decode_stored_settings(&Value::String(
            json!({ "state": { "theme": "system" }, "version": 0 }).to_string(),
        ))
        .unwrap();

        assert!(settings.main_window_size.is_none());
    }

    #[test]
    fn valid_main_window_geometry_round_trips() {
        let settings = decode_stored_settings(&Value::String(
            json!({
                "state": { "mainWindowSize": { "width": 1440, "height": 900 } },
                "version": 6
            })
            .to_string(),
        ))
        .unwrap();

        assert_eq!(
            settings
                .main_window_size
                .as_ref()
                .map(|size| (size.width, size.height)),
            Some((1440, 900))
        );
    }

    #[test]
    fn malformed_and_out_of_range_geometry_is_dropped() {
        for geometry in [
            json!({ "width": "1440", "height": 900 }),
            json!({ "width": 959, "height": 900 }),
            json!({ "width": 1440, "height": 16_385 }),
        ] {
            let settings = decode_stored_settings(&Value::String(
                json!({ "state": { "mainWindowSize": geometry }, "version": 6 }).to_string(),
            ))
            .unwrap();
            assert!(settings.main_window_size.is_none());
        }
    }

    #[test]
    fn decodes_disabled_last_used_download_directory_setting() {
        let stored = json!({
            "state": {
                "rememberLastUsedDownloadDirectory": false
            },
            "version": 3
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert!(!settings.remember_last_used_download_directory);
    }

    #[test]
    fn ignores_legacy_extension_pairing_token_field() {
        // Older standard installs persisted `extensionPairingToken` as
        // plaintext inside the settings document. It now lives in the OS
        // keychain and is no longer part of PersistedSettings; portable mode
        // deliberately keeps its token in the portable settings document.
        // serde ignores the unknown field so existing installs decode without
        // error; standard-mode migration drops the plaintext value.
        let stored = json!({
            "state": {
                "extensionPairingToken": "plaintext-leaked-secret",
                "maxConcurrentDownloads": 5
            },
            "version": 0
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        assert_eq!(settings.max_concurrent_downloads, 5);
    }

    #[test]
    fn preserves_portable_pairing_token_when_startup_save_races() {
        let existing = json!({
            "state": {
                "extensionPairingToken": "portable-token",
                "maxConcurrentDownloads": 3
            },
            "version": 3
        })
        .to_string();
        let incoming = json!({
            "state": {
                "extensionPairingToken": "",
                "maxConcurrentDownloads": 5
            },
            "version": 3
        })
        .to_string();

        let merged = preserve_portable_pairing_token(Some(&existing), &incoming).unwrap();
        let document: Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(
            document["state"]["extensionPairingToken"],
            "portable-token"
        );
        assert_eq!(document["state"]["maxConcurrentDownloads"], 5);
    }

    #[test]
    fn manual_run_now_config_edit_does_not_resurrect_retired_stop_snapshot() {
        let existing = json!({
            "state": {
                "scheduler": {
                    "enabled": true,
                    "startTime": "01:00",
                    "stopTime": "02:00",
                    "stopTimeEnabled": true,
                    "everyday": true,
                    "selectedDays": [0, 1, 2, 3, 4, 5, 6],
                    "selectedQueueIds": ["main"]
                },
                "schedulerRunning": true,
                "schedulerLastStartKey": "2026-12-27@01:00-start",
                "schedulerActiveRunSnapshot": {
                    "startKey": "2026-12-27@01:00-start",
                    "stopKey": null,
                    "stopMinute": null,
                    "queueIds": null
                }
            },
            "version": 6
        })
        .to_string();
        // During a manual Run Now session after an earlier scheduled run's
        // stop snapshot was retired, editing stopTime must NOT resurrect an
        // overdue stopKey from schedulerLastStartKey.
        let incoming = json!({
            "state": {
                "scheduler": {
                    "enabled": true,
                    "startTime": "01:00",
                    "stopTime": "02:30",
                    "stopTimeEnabled": true,
                    "everyday": true,
                    "selectedDays": [0, 1, 2, 3, 4, 5, 6],
                    "selectedQueueIds": ["main"]
                },
                "schedulerRunning": true
            },
            "version": 6
        })
        .to_string();

        let merged = preserve_scheduler_runtime_keys(Some(&existing), &incoming).unwrap();
        let document: Value = serde_json::from_str(&merged).unwrap();
        let snapshot = &document["state"]["schedulerActiveRunSnapshot"];
        assert!(
            snapshot["stopKey"].is_null(),
            "retired stop snapshot must stay retired during manual Run Now: {snapshot}"
        );
    }

    #[test]
    fn enabling_stop_time_mid_scheduled_run_computes_stop_key_and_sanitizes_proxy_bypass() {
        let existing = json!({
            "state": {
                "scheduler": {
                    "enabled": true,
                    "startTime": "01:00",
                    "stopTime": "02:00",
                    "stopTimeEnabled": false,
                    "everyday": true,
                    "selectedDays": [0, 1, 2, 3, 4, 5, 6],
                    "selectedQueueIds": ["main"]
                },
                "schedulerRunning": true,
                "schedulerLastStartKey": "2026-12-27@01:00-start",
                "schedulerActiveRunSnapshot": {
                    "startKey": "2026-12-27@01:00-start",
                    "stopKey": null,
                    "stopMinute": null,
                    "queueIds": ["main"]
                }
            },
            "version": 6
        })
        .to_string();
        let incoming = json!({
            "state": {
                "scheduler": {
                    "enabled": true,
                    "startTime": "01:00",
                    "stopTime": "02:30",
                    "stopTimeEnabled": true,
                    "everyday": true,
                    "selectedDays": [0, 1, 2, 3, 4, 5, 6],
                    "selectedQueueIds": ["main"]
                },
                "schedulerRunning": true,
                "proxyBypass": "localhost\n*.corp.internal\t127.0.0.1"
            },
            "version": 6
        })
        .to_string();

        let merged = preserve_scheduler_runtime_keys(Some(&existing), &incoming).unwrap();
        let document: Value = serde_json::from_str(&merged).unwrap();
        let snapshot = &document["state"]["schedulerActiveRunSnapshot"];
        assert_eq!(snapshot["stopKey"], "2026-12-27@02:30-stop");
        assert_eq!(snapshot["stopMinute"], 150);

        let sanitized = canonicalize_torrent_network_settings(&merged).unwrap();
        let sanitized_doc: Value = serde_json::from_str(&sanitized).unwrap();
        assert_eq!(
            sanitized_doc["state"]["proxyBypass"],
            "localhost, *.corp.internal, 127.0.0.1"
        );
        let decoded = decode_stored_settings(&Value::String(merged)).unwrap();
        assert_eq!(decoded.proxy_bypass, "localhost, *.corp.internal, 127.0.0.1");
    }

    #[test]
    fn migrates_and_sanitizes_macos_visibility_mode() {
        let legacy_dock_only = decode_stored_settings(&Value::String(
            json!({
                "state": { "showMenuBarIcon": false, "hideDockIconWhenClosed": false },
                "version": 6
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(
            legacy_dock_only.mac_os_visibility_mode,
            crate::ipc::MacOsVisibilityMode::Dock
        );

        let legacy_52 = decode_stored_settings(&Value::String(
            json!({
                "state": { "showMenuBarIcon": true, "hideDockIconWhenClosed": true },
                "version": 6
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(
            legacy_52.mac_os_visibility_mode,
            crate::ipc::MacOsVisibilityMode::Both
        );
        assert!(legacy_52.hide_dock_icon_when_closed);

        let menu_bar_only = decode_stored_settings(&Value::String(
            json!({
                "state": { "macOsVisibilityMode": "menuBar" },
                "version": 7
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(
            menu_bar_only.mac_os_visibility_mode,
            crate::ipc::MacOsVisibilityMode::MenuBar
        );

        let malformed = decode_stored_settings(&Value::String(
            json!({
                "state": { "macOsVisibilityMode": "everywhere", "showMenuBarIcon": false },
                "version": 7
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(
            malformed.mac_os_visibility_mode,
            crate::ipc::MacOsVisibilityMode::Both
        );
    }

    #[test]
    fn migrates_and_sanitizes_custom_download_categories_and_resolves_destinations() {
        let stored = json!({
            "state": {
                "baseDownloadFolder": "/Users/test/Downloads",
                "downloadCategories": [
                    {
                        "id": "Documents",
                        "name": "Ignored built-in rename",
                        "isBuiltIn": true,
                        "extensions": ["pdf", "doc", "epub", "../bad"],
                        "subfolder": "../Docs/./Files",
                        "icon": "file-text",
                        "color": "blue"
                    },
                    {
                        "id": "custom:ebooks",
                        "name": "Ebooks",
                        "isBuiltIn": false,
                        "extensions": [".EPUB", "mobi", "azw3", "a/b"],
                        "subfolder": "Library/Ebooks",
                        "icon": "book-open",
                        "color": "emerald"
                    },
                    {
                        "id": "custom:code",
                        "name": "Code",
                        "isBuiltIn": false,
                        "extensions": ["rs", "ts", "toml"],
                        "subfolder": "Code",
                        "directoryOverride": "/Volumes/Work/Code",
                        "icon": "invalid-icon",
                        "color": "invalid-color"
                    },
                    {
                        "id": "custom:empty-name",
                        "name": "   ",
                        "isBuiltIn": false,
                        "extensions": ["foo"],
                        "subfolder": "Foo",
                        "icon": "folder",
                        "color": "sky"
                    },
                    {
                        "id": "Other",
                        "name": "",
                        "isBuiltIn": true,
                        "extensions": ["should-be-cleared"],
                        "subfolder": "Other",
                        "icon": "file-question",
                        "color": "slate"
                    }
                ]
            },
            "version": 7
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        // All 8 built-ins + 2 valid custom categories, with Other pinned last.
        assert_eq!(settings.download_categories.len(), 10);
        assert_eq!(settings.download_categories.last().unwrap().id, "Other");
        assert!(settings.download_categories.last().unwrap().extensions.is_empty());

        let docs = settings
            .download_categories
            .iter()
            .find(|rule| rule.id == "Documents")
            .unwrap();
        assert_eq!(docs.subfolder, "Docs/Files");
        assert!(docs.name.is_empty());
        // Custom category claimed "epub" so Documents does not duplicate it.
        assert!(!docs.extensions.contains(&"epub".to_string()));
        assert!(docs.extensions.contains(&"pdf".to_string()));
        assert!(!docs.extensions.contains(&"../bad".to_string()));

        let ebooks = settings
            .download_categories
            .iter()
            .find(|rule| rule.id == "custom:ebooks")
            .unwrap();
        assert_eq!(ebooks.extensions, vec!["epub", "mobi", "azw3"]);
        assert_eq!(
            super::resolve_category_destination_path(&settings, "custom:ebooks"),
            "/Users/test/Downloads/Library/Ebooks"
        );

        let code = settings
            .download_categories
            .iter()
            .find(|rule| rule.id == "custom:code")
            .unwrap();
        assert_eq!(code.icon, "folder");
        assert_eq!(code.color, "sky");
        assert_eq!(
            super::resolve_category_destination_path(&settings, "custom:code"),
            "/Volumes/Work/Code"
        );

        // Unknown / deleted category falls back to Other.
        assert_eq!(
            super::resolve_category_destination_path(&settings, "custom:deleted"),
            "/Users/test/Downloads/Other"
        );
    }

    #[test]
    fn isolates_malformed_category_entries_and_guards_windows_reserved_subfolders() {
        let stored = json!({
            "state": {
                "baseDownloadFolder": "/Users/test/Downloads",
                "downloadCategories": [
                    "not-an-object",
                    { "id": 123, "name": "Broken" },
                    {
                        "id": "custom:ebooks",
                        "name": "Ebooks",
                        "isBuiltIn": false,
                        "extensions": ["epub"],
                        "subfolder": "CON/NUL.txt/Books"
                    },
                    {
                        "id": "custom:partial",
                        "name": "Markdown",
                        "extensions": ["md"]
                    }
                ]
            },
            "version": 6
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();

        let ebooks = settings
            .download_categories
            .iter()
            .find(|rule| rule.id == "custom:ebooks")
            .expect("valid custom category must survive malformed sibling entries");
        assert_eq!(ebooks.subfolder, "category-CON/category-NUL.txt/Books");

        let markdown = settings
            .download_categories
            .iter()
            .find(|rule| rule.id == "custom:partial")
            .expect("custom category with omitted optional fields must survive");
        assert_eq!(markdown.subfolder, "Markdown");
        assert_eq!(markdown.icon, "folder");
        assert_eq!(markdown.color, "sky");
    }

    #[test]
    fn hardens_category_ids_subfolders_partial_builtins_and_visibility_canonicalization() {
        // 1. canonicalize_torrent_network_settings must preserve an invalid
        // macOsVisibilityMode normalized to "both" rather than deleting it and
        // letting legacy showMenuBarIcon=false drift to "dock" in the frontend.
        let malformed_vis = json!({
            "state": {
                "macOsVisibilityMode": "everywhere",
                "showMenuBarIcon": false,
                "hideDockIconWhenClosed": false
            },
            "version": 7
        });
        let canonical =
            super::canonicalize_torrent_network_settings(&malformed_vis.to_string()).unwrap();
        let canonical_value: Value = serde_json::from_str(&canonical).unwrap();
        assert_eq!(
            canonical_value["state"]["macOsVisibilityMode"],
            Value::String("both".to_string())
        );

        // 2. Reject prototype/filter/non-custom IDs, don't poison seen_ids on
        // invalid entries, preserve omitted built-in extensions/subfolder,
        // deduplicate before 64-cap, and reject Windows drive-relative/ADS/illegal subfolders.
        let mut many_dups: Vec<Value> = (0..70).map(|_| json!("pdf")).collect();
        many_dups.push(json!("pkg.tar.zst"));
        many_dups.push(json!("a.b.c.d")); // 4-part extension rejected

        let stored = json!({
            "state": {
                "baseDownloadFolder": "/Users/test/Downloads",
                "downloadCategories": [
                    { "id": "documents", "extensions": ["should-not-poison"] },
                    { "id": "Documents" },
                    { "id": "toString", "name": "Proto", "extensions": ["xyz"] },
                    { "id": "constructor", "name": "Proto2", "extensions": ["xyz2"] },
                    { "id": "all", "name": "AllFilter", "extensions": ["all1"] },
                    { "id": "queue:main", "name": "QueueFilter", "extensions": ["q1"] },
                    { "id": "custom:books", "name": "   ", "extensions": ["bad"] },
                    {
                        "id": "custom:books",
                        "name": "Books: Sci-Fi?",
                        "extensions": many_dups,
                        "subfolder": "C:Evil/Books:stream/CON .txt/Sub./Good"
                    }
                ]
            },
            "version": 7
        });

        let settings = decode_stored_settings(&Value::String(stored.to_string())).unwrap();
        assert!(!settings.download_categories.iter().any(|r| {
            matches!(r.id.as_str(), "toString" | "constructor" | "all" | "queue:main")
        }));

        let docs = settings
            .download_categories
            .iter()
            .find(|r| r.id == "Documents")
            .unwrap();
        assert_eq!(docs.subfolder, "Documents");
        assert!(docs.extensions.contains(&"docx".to_string()));

        let books = settings
            .download_categories
            .iter()
            .find(|r| r.id == "custom:books")
            .expect("valid custom:books after empty-name sibling must survive");
        assert_eq!(books.extensions, vec!["pdf", "pkg.tar.zst"]);
        // C:Evil and Books:stream dropped; CON .txt prefixed; trailing dot stripped from Sub.
        assert_eq!(books.subfolder, "category-CON .txt/Sub/Good");
    }
}
