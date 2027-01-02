use base64::Engine as _;
use crate::ipc::{
    DownloadAllocationEvent, DownloadStateEvent, DownloadStateProgress, DownloadStatus,
    QueueDirection,
};
use crate::power::PowerManager;
use crate::retry::{
    aria2_error_code, backoff_and_emit, is_transient_network_error, network_error_class,
    BackoffOutcome, MAX_RETRIES,
};
use log;
use serde::Deserialize;
use serde_json;
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use tokio::sync::{Mutex, Notify, OnceCell, OwnedMutexGuard, OwnedSemaphorePermit, Semaphore};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParkAria2PermitOutcome {
    Parked,
    DeferredBySystemAction,
    Stale,
}

/// Default capacity when no setting is read yet.
pub const DEFAULT_MAX_CONCURRENT: usize = 3;
pub const MAX_QUEUE_CONCURRENT: usize = 12;
const MAX_PENDING_DOWNLOAD_STARTS: usize = 1024;
pub const MEDIA_RUN_CANCELLED: &str = "__firelink_media_run_cancelled__";
pub const DOWNLOAD_CONNECTIONS_MIN: i32 = 1;
pub const DOWNLOAD_CONNECTIONS_MAX: i32 = 16;
const MAX_CONCURRENT_MIRROR_PROBES: usize = 8;
// The frontend refreshes this lease every 20 seconds. A bounded expiry
// releases a queue if the renderer disappears before its finally cleanup.
const QUEUE_START_BATCH_HOLD_LEASE: Duration = Duration::from_secs(90);

fn encode_aria2_torrent_payload(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

pub const MAX_TORRENT_PIECE_PRIORITY_SIZE_MIB: u64 = 1024;
pub const MAX_TORRENT_TRACKER_TIMEOUT: u32 = 604_800;
pub const MAX_TORRENT_TRACKER_INTERVAL: u32 = 604_800;
pub const DEFAULT_TORRENT_MAX_OPEN_FILES: u32 = 512;
pub const MIN_TORRENT_MAX_OPEN_FILES: u32 = 1;
pub const MAX_TORRENT_MAX_OPEN_FILES: u32 = 4_096;
pub const DEFAULT_TORRENT_DHT_MESSAGE_TIMEOUT: u32 = 10;
pub const MIN_TORRENT_DHT_MESSAGE_TIMEOUT: u32 = 1;
// Aria2 1.37.0 rejects values above 60 during option parsing. Keep this
// boundary aligned with the bundled engine so a saved setting cannot prevent
// the daemon from starting.
pub const MAX_TORRENT_DHT_MESSAGE_TIMEOUT: u32 = 60;
pub const DEFAULT_TORRENT_MAX_CONCURRENT_SEEDS: u32 = 5;
pub const MIN_TORRENT_MAX_CONCURRENT_SEEDS: u32 = 1;
pub const MAX_TORRENT_MAX_CONCURRENT_SEEDS: u32 = 64;
pub const MAX_TORRENT_NETWORK_VALUE_LENGTH: usize = 256;
pub const MAX_TORRENT_PEER_ID_PREFIX_BYTES: usize = 20;
pub const MAX_TORRENT_PEER_AGENT_LENGTH: usize = 128;
pub const MAX_TORRENT_PIECES_FOR_PROGRESS: u64 = 10_000_000;
pub const MAX_TORRENT_AVAILABILITY_PEERS: usize = 4_096;
/// Poller gaps beyond this bounded interval are treated conservatively. In
/// particular, a suspended machine must not accrue wall-clock seed time.
pub const MAX_TORRENT_SEED_ACCOUNTING_INTERVAL_SECS: u64 = 5;
pub const MAX_TORRENT_WEB_SEEDS: usize = 256;
pub const MAX_TORRENT_WEB_SEED_URI_LENGTH: usize = 2_048;
pub const MIN_TORRENT_LISTEN_PORT: u16 = 1024;
pub const DEFAULT_TORRENT_LISTEN_PORT_SPEC: &str = "6881-6999";
pub const DEFAULT_ARIA2_DISK_CACHE: &str = "64M";
pub const MAX_ARIA2_DISK_CACHE_MIB: u64 = 1024;
pub const MAX_MINIMUM_NORMAL_DOWNLOAD_SPEED_KIB: u32 = 1_048_576;
const MAX_ARIA2_MAGNET_FOLLOWED_GIDS: usize = 16;
const ARIA2_MAGNET_CHILD_HANDOFF_TIMEOUT: Duration = Duration::from_secs(60);

/// A per-download zero is different from an empty/global limit: Aria2 uses
/// `0` to remove the item cap, which intentionally lets an item override the
/// daemon-wide limit. Keep that sentinel through payloads, retries, and live
/// GID updates instead of normalizing it to `None`.
fn normalize_download_speed_limit(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed == "0" {
        Some("0".to_string())
    } else {
        crate::aria2_speed_limit_wire_value(trimmed)
    }
}

pub fn normalize_minimum_normal_download_speed_kib(value: u32) -> Result<u32, String> {
    if value > MAX_MINIMUM_NORMAL_DOWNLOAD_SPEED_KIB {
        return Err(format!(
            "minimum normal download speed must be between 0 and {MAX_MINIMUM_NORMAL_DOWNLOAD_SPEED_KIB} KiB/s"
        ));
    }
    Ok(value)
}

pub fn normalize_sftp_host_key_md(value: Option<&str>) -> Result<Option<String>, String> {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let (kind, digest) = value
        .split_once('=')
        .ok_or_else(|| "SFTP host-key fingerprint must use TYPE=DIGEST form".to_string())?;
    let kind = kind.trim().to_ascii_lowercase();
    let digest = digest.trim().to_ascii_lowercase();
    let expected_length = match kind.as_str() {
        "md5" => 32,
        "sha-1" => 40,
        _ => return Err("SFTP host-key fingerprint type must be md5 or sha-1".to_string()),
    };
    if digest.len() != expected_length || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(format!(
            "SFTP {kind} host-key fingerprint must contain exactly {expected_length} hexadecimal characters"
        ));
    }
    Ok(Some(format!("{kind}={digest}")))
}

pub fn normalize_torrent_bind_address(value: Option<&str>) -> Result<Option<String>, String> {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if value.len() > MAX_TORRENT_NETWORK_VALUE_LENGTH
        || value.chars().any(char::is_control)
    {
        return Err("Torrent bind address is too long or contains control characters".to_string());
    }
    let address = value
        .parse::<std::net::IpAddr>()
        .map_err(|_| "Torrent bind address must be a valid IPv4 or IPv6 address".to_string())?;
    Ok(Some(address.to_string()))
}

pub fn normalize_aria2_disk_cache(value: Option<&str>) -> Result<String, String> {
    let value = value.map(str::trim).filter(|value| !value.is_empty()).unwrap_or(DEFAULT_ARIA2_DISK_CACHE);
    if value == "0" {
        return Ok("0".to_string());
    }
    let (digits, multiplier, suffix) = match value.as_bytes().last().copied() {
        Some(b'k' | b'K') => (&value[..value.len() - 1], 1_u64, "K"),
        Some(b'm' | b'M') => (&value[..value.len() - 1], 1024_u64, "M"),
        _ => return Err("Aria2 disk cache must be 0 or a positive value ending in K or M".to_string()),
    };
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("Aria2 disk cache must be 0 or a positive value ending in K or M".to_string());
    }
    let amount = digits
        .parse::<u64>()
        .map_err(|_| "Aria2 disk cache is too large".to_string())?;
    let kib = amount
        .checked_mul(multiplier)
        .ok_or_else(|| "Aria2 disk cache is too large".to_string())?;
    if kib == 0 || kib > MAX_ARIA2_DISK_CACHE_MIB * 1024 {
        return Err(format!(
            "Aria2 disk cache must be between 1K and {MAX_ARIA2_DISK_CACHE_MIB}M"
        ));
    }
    Ok(format!("{amount}{suffix}"))
}

pub fn normalize_torrent_file_allocation(value: Option<&str>) -> Result<String, String> {
    match value.map(str::trim).filter(|value| !value.is_empty()) {
        None => Ok("none".to_string()),
        Some("prealloc") => Ok("prealloc".to_string()),
        Some("falloc") => Ok("falloc".to_string()),
        Some("trunc") => Ok("trunc".to_string()),
        Some("none") => Ok("none".to_string()),
        Some(_) => Err("Torrent file allocation must be prealloc, falloc, trunc, or none".to_string()),
    }
}

pub fn clamp_download_connections(connections: i32) -> i32 {
    connections.clamp(DOWNLOAD_CONNECTIONS_MIN, DOWNLOAD_CONNECTIONS_MAX)
}

pub fn normalize_torrent_max_open_files(value: u32) -> Result<u32, String> {
    if !(MIN_TORRENT_MAX_OPEN_FILES..=MAX_TORRENT_MAX_OPEN_FILES).contains(&value) {
        return Err(format!(
            "torrent maximum open files must be between {MIN_TORRENT_MAX_OPEN_FILES} and {MAX_TORRENT_MAX_OPEN_FILES}"
        ));
    }
    Ok(value)
}

pub fn normalize_torrent_dht_message_timeout(value: u32) -> Result<u32, String> {
    if !(MIN_TORRENT_DHT_MESSAGE_TIMEOUT..=MAX_TORRENT_DHT_MESSAGE_TIMEOUT).contains(&value) {
        return Err(format!(
            "DHT message timeout must be between {MIN_TORRENT_DHT_MESSAGE_TIMEOUT} and {MAX_TORRENT_DHT_MESSAGE_TIMEOUT} seconds"
        ));
    }
    Ok(value)
}

pub(crate) fn normalize_torrent_web_seed_uri(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() || value.len() > MAX_TORRENT_WEB_SEED_URI_LENGTH {
        return Err(format!(
            "Torrent web-seed URIs must be between 1 and {MAX_TORRENT_WEB_SEED_URI_LENGTH} bytes"
        ));
    }
    if value.chars().any(char::is_control) {
        return Err("Torrent web-seed URIs must not contain control characters".to_string());
    }
    let parsed = url::Url::parse(value).map_err(|_| "Torrent web-seed URI is invalid".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Torrent web-seed URI must use HTTP or HTTPS".to_string());
    }
    if parsed.host_str().is_none_or(str::is_empty)
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return Err("Torrent web-seed URI must have a host and no credentials or fragment".to_string());
    }
    crate::network::validate_url(
        &parsed,
        &["http", "https"],
        crate::network::CredentialPolicy::Reject(
            "Torrent web-seed URI must have a host and no credentials or fragment",
        ),
    )?;
    Ok(parsed.to_string())
}

pub fn normalize_torrent_web_seeds(
    seeds: Option<&[crate::ipc::TorrentWebSeed]>,
    files: &[crate::ipc::TorrentFile],
) -> Result<Vec<crate::ipc::TorrentWebSeed>, String> {
    let Some(seeds) = seeds else {
        return Ok(Vec::new());
    };
    if seeds.len() > MAX_TORRENT_WEB_SEEDS {
        return Err(format!("a Torrent may have at most {MAX_TORRENT_WEB_SEEDS} web seeds"));
    }
    let mut normalized = Vec::with_capacity(seeds.len());
    let mut seen = HashSet::new();
    for seed in seeds {
        if !files.iter().any(|file| file.index == seed.file_index) {
            return Err(format!("Torrent web-seed file index {} is out of range", seed.file_index));
        }
        let uri = normalize_torrent_web_seed_uri(&seed.uri)?;
        if seen.insert((seed.file_index, uri.clone())) {
            normalized.push(crate::ipc::TorrentWebSeed {
                file_index: seed.file_index,
                uri,
            });
        }
    }
    Ok(normalized)
}

pub(crate) fn normalize_torrent_mirror_uris(
    mirrors: Option<&str>,
) -> Result<Vec<String>, String> {
    let mut normalized = Vec::new();
    for uri in crate::collect_download_uris("", mirrors) {
        let uri = normalize_torrent_web_seed_uri(&uri)?;
        if !normalized.iter().any(|existing| existing == &uri) {
            if normalized.len() >= MAX_TORRENT_WEB_SEEDS {
                return Err(format!(
                    "a Torrent may have at most {MAX_TORRENT_WEB_SEEDS} fallback web seeds"
                ));
            }
            normalized.push(uri);
        }
    }
    Ok(normalized)
}

fn expand_torrent_web_seed_uri(
    seed: &crate::ipc::TorrentWebSeed,
    files: &[crate::ipc::TorrentFile],
) -> Result<String, String> {
    let uri = normalize_torrent_web_seed_uri(&seed.uri)?;
    if files.len() <= 1 {
        return Ok(uri);
    }
    let file = files
        .iter()
        .find(|file| file.index == seed.file_index)
        .ok_or_else(|| "Torrent web-seed file index is out of range".to_string())?;
    let mut parsed = url::Url::parse(&uri).map_err(|_| "Torrent web-seed URI is invalid".to_string())?;
    let base_path = parsed.path().trim_end_matches('/').to_string();
    parsed.set_path(&base_path);
    {
        let mut path = parsed
            .path_segments_mut()
            .map_err(|_| "Torrent web-seed URI cannot accept a file path".to_string())?;
        for segment in file.path.replace('\\', "/").split('/') {
            if !segment.is_empty() && segment != "." && segment != ".." {
                path.push(segment);
            }
        }
    }
    Ok(parsed.to_string())
}

pub fn expand_torrent_web_seeds(
    seeds: &[crate::ipc::TorrentWebSeed],
    files: &[crate::ipc::TorrentFile],
) -> Result<Vec<(u32, String)>, String> {
    let normalized = normalize_torrent_web_seeds(Some(seeds), files)?;
    normalized
        .iter()
        .map(|seed| Ok((seed.file_index, expand_torrent_web_seed_uri(seed, files)?)))
        .collect()
}

type TorrentFileUriSets = HashMap<u32, HashSet<String>>;
type TorrentWebSeedPair = (u32, String);

fn normalize_aria2_torrent_file_uris(
    entries: Vec<(u32, Vec<String>)>,
    files: &[crate::ipc::TorrentFile],
) -> Result<TorrentFileUriSets, String> {
    let expected_indices = files.iter().map(|file| file.index).collect::<HashSet<_>>();
    if expected_indices.len() != files.len() || entries.len() != files.len() {
        return Err("aria2.getFiles returned an unexpected Torrent file set".to_string());
    }

    let mut normalized = HashMap::with_capacity(entries.len());
    for (file_index, uris) in entries {
        if file_index == 0 || !expected_indices.contains(&file_index) {
            return Err("aria2.getFiles returned an unknown Torrent file index".to_string());
        }
        if normalized.contains_key(&file_index) {
            return Err("aria2.getFiles returned a duplicate Torrent file index".to_string());
        }
        if uris.len() > MAX_TORRENT_WEB_SEEDS.saturating_mul(3) {
            return Err(
                "aria2.getFiles returned too many Torrent web seeds for one file".to_string(),
            );
        }
        let mut file_uris = HashSet::with_capacity(uris.len());
        for uri in uris {
            file_uris.insert(normalize_torrent_web_seed_uri(&uri)?);
        }
        normalized.insert(file_index, file_uris);
    }

    if files
        .iter()
        .any(|file| !normalized.contains_key(&file.index))
    {
        return Err("aria2.getFiles omitted a Torrent file".to_string());
    }
    Ok(normalized)
}

fn parse_aria2_torrent_file_uris(
    value: &serde_json::Value,
) -> Result<Vec<(u32, Vec<String>)>, String> {
    let entries = value
        .as_array()
        .ok_or_else(|| "aria2.getFiles returned a non-array result".to_string())?;
    let mut file_uris = Vec::with_capacity(entries.len());
    for entry in entries {
        let object = entry
            .as_object()
            .ok_or_else(|| "aria2.getFiles returned malformed Torrent file data".to_string())?;
        let file_index = parse_aria2_decimal(object.get("index"), "file index")?
            .try_into()
            .map_err(|_| "aria2.getFiles returned an invalid Torrent file index".to_string())?;
        let uris = object
            .get("uris")
            .and_then(serde_json::Value::as_array)
            .ok_or_else(|| "aria2.getFiles returned malformed Torrent URI data".to_string())?;
        let mut parsed_uris = Vec::with_capacity(uris.len());
        for entry in uris {
            let uri = entry
                .get("uri")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| {
                    "aria2.getFiles returned a malformed Torrent URI entry".to_string()
                })?;
            parsed_uris.push(uri.to_string());
        }
        file_uris.push((file_index, parsed_uris));
    }
    Ok(file_uris)
}

fn expected_initial_torrent_web_seed_state(
    current: &TorrentFileUriSets,
    explicit: &[TorrentWebSeedPair],
) -> TorrentFileUriSets {
    let mut expected = current.clone();
    for (file_index, uri) in explicit {
        expected.entry(*file_index).or_default().insert(uri.clone());
    }
    expected
}

fn expand_aria2_torrent_web_seed_source(
    source: &str,
    metadata: &crate::torrent::ParsedTorrent,
    file: &crate::ipc::TorrentFile,
) -> Result<String, String> {
    let uri = normalize_torrent_web_seed_uri(source)?;
    let mut parsed =
        url::Url::parse(&uri).map_err(|_| "Torrent web-seed URI is invalid".to_string())?;
    if metadata.files.len() == 1 {
        if parsed.path().ends_with('/') {
            let mut segments = parsed
                .path_segments_mut()
                .map_err(|_| "Torrent web-seed URI cannot accept a file path".to_string())?;
            segments.push(&metadata.name);
        }
        return Ok(parsed.to_string());
    }

    {
        let mut segments = parsed
            .path_segments_mut()
            .map_err(|_| "Torrent web-seed URI cannot accept a file path".to_string())?;
        segments.push(&metadata.name);
        for segment in file.path.split('/') {
            if !segment.is_empty() && segment != "." && segment != ".." {
                segments.push(segment);
            }
        }
    }
    Ok(parsed.to_string())
}

fn expand_torrent_web_seed_sources(
    sources: &[String],
    metadata: &crate::torrent::ParsedTorrent,
) -> Result<HashSet<TorrentWebSeedPair>, String> {
    let mut expanded = HashSet::new();
    for source in sources {
        for file in &metadata.files {
            expanded.insert((
                file.index,
                expand_aria2_torrent_web_seed_source(source, metadata, file)?,
            ));
        }
    }
    Ok(expanded)
}

fn plan_torrent_web_seed_change(
    current: &TorrentFileUriSets,
    baseline: &HashSet<TorrentWebSeedPair>,
    old: &[TorrentWebSeedPair],
    new: &[TorrentWebSeedPair],
) -> Result<(TorrentFileUriSets, Vec<(u32, Vec<String>, Vec<String>)>), String> {
    if old.iter().any(|(file_index, uri)| {
        !current
            .get(file_index)
            .is_some_and(|uris| uris.contains(uri))
    }) {
        return Err("Aria2 web-seed state differs from Firelink's persisted state".to_string());
    }

    let mut allowed_current = baseline.clone();
    allowed_current.extend(old.iter().cloned());
    if current.iter().any(|(file_index, uris)| {
        uris.iter()
            .any(|uri| !allowed_current.contains(&(*file_index, uri.clone())))
    }) {
        return Err("Aria2 web-seed state differs from Firelink's persisted state".to_string());
    }

    let mut expected = current.clone();
    for (file_index, uri) in old {
        if !baseline.contains(&(*file_index, uri.clone())) {
            let Some(file_uris) = expected.get_mut(file_index) else {
                return Err("Aria2 web-seed state contains an unknown Torrent file index".to_string());
            };
            file_uris.remove(uri);
        }
    }
    for (file_index, uri) in new {
        let Some(file_uris) = expected.get_mut(file_index) else {
            return Err("Aria2 web-seed state contains an unknown Torrent file index".to_string());
        };
        file_uris.insert(uri.clone());
    }

    let mut file_indices = current.keys().copied().collect::<HashSet<_>>();
    file_indices.extend(expected.keys().copied());
    let mut file_indices = file_indices.into_iter().collect::<Vec<_>>();
    file_indices.sort_unstable();
    let mut changes = Vec::new();
    for file_index in file_indices {
        let Some(current_uris) = current.get(&file_index) else {
            return Err("Aria2 web-seed state contains an unknown Torrent file index".to_string());
        };
        let Some(expected_uris) = expected.get(&file_index) else {
            return Err("Aria2 web-seed state contains an unknown Torrent file index".to_string());
        };
        let mut delete = current_uris
            .difference(expected_uris)
            .cloned()
            .collect::<Vec<_>>();
        let mut add = expected_uris
            .difference(current_uris)
            .cloned()
            .collect::<Vec<_>>();
        delete.sort();
        add.sort();
        if !delete.is_empty() || !add.is_empty() {
            changes.push((file_index, delete, add));
        }
    }
    Ok((expected, changes))
}

pub fn normalize_torrent_max_concurrent_seeds(value: u32) -> Result<u32, String> {
    if !(MIN_TORRENT_MAX_CONCURRENT_SEEDS..=MAX_TORRENT_MAX_CONCURRENT_SEEDS).contains(&value) {
        return Err(format!(
            "maximum concurrent Torrent seeds must be between {MIN_TORRENT_MAX_CONCURRENT_SEEDS} and {MAX_TORRENT_MAX_CONCURRENT_SEEDS}"
        ));
    }
    Ok(value)
}

fn normalize_optional_torrent_network_value(
    value: Option<&str>,
    field: &str,
) -> Result<Option<String>, String> {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if value.len() > MAX_TORRENT_NETWORK_VALUE_LENGTH
        || value.chars().any(|character| character.is_control())
    {
        return Err(format!("{field} is too long or contains control characters"));
    }
    Ok(Some(value.to_string()))
}

fn normalize_torrent_port(value: &str, field: &str) -> Result<u16, String> {
    let port = value
        .trim()
        .parse::<u32>()
        .map_err(|_| format!("{field} contains an invalid port"))?;
    if !(1..=u16::MAX as u32).contains(&port) {
        return Err(format!("{field} ports must be between 1 and 65535"));
    }
    Ok(port as u16)
}

fn normalize_torrent_listen_port(value: &str, field: &str) -> Result<u16, String> {
    let port = normalize_torrent_port(value, field)?;
    if port < MIN_TORRENT_LISTEN_PORT {
        return Err(format!(
            "{field} ports must be between {MIN_TORRENT_LISTEN_PORT} and 65535"
        ));
    }
    Ok(port)
}

pub(crate) fn normalize_torrent_port_spec(
    value: Option<&str>,
    field: &str,
) -> Result<Option<String>, String> {
    let Some(value) = normalize_optional_torrent_network_value(value, field)? else {
        return Ok(None);
    };
    let mut normalized = Vec::new();
    for entry in value.split(',') {
        let entry = entry.trim();
        if entry.is_empty() {
            return Err(format!("{field} contains an empty port entry"));
        }
        if let Some((start, end)) = entry.split_once('-') {
            let start = normalize_torrent_listen_port(start, field)?;
            let end = normalize_torrent_listen_port(end, field)?;
            if start > end {
                return Err(format!("{field} contains a reversed port range"));
            }
            normalized.push(format!("{start}-{end}"));
        } else {
            normalized.push(normalize_torrent_listen_port(entry, field)?.to_string());
        }
    }
    Ok(Some(normalized.join(",")))
}

pub(crate) fn torrent_port_spec_contains(spec: &str, port: u16) -> bool {
    spec.split(',').any(|entry| {
        let entry = entry.trim();
        if let Some((start, end)) = entry.split_once('-') {
            matches!((start.parse::<u16>(), end.parse::<u16>()), (Ok(start), Ok(end)) if start <= port && port <= end)
        } else {
            entry.parse::<u16>() == Ok(port)
        }
    })
}

pub(crate) fn normalize_torrent_external_ip(
    value: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(value) = normalize_optional_torrent_network_value(value, "Torrent external IP")?
    else {
        return Ok(None);
    };
    let address = value
        .parse::<std::net::IpAddr>()
        .map_err(|_| "Torrent external IP must be a valid IPv4 or IPv6 address".to_string())?;
    Ok(Some(address.to_string()))
}

pub(crate) fn normalize_torrent_dht_entry_point(
    value: Option<&str>,
    ipv6: bool,
) -> Result<Option<String>, String> {
    let field = if ipv6 {
        "IPv6 DHT entry point"
    } else {
        "IPv4 DHT entry point"
    };
    let Some(value) = normalize_optional_torrent_network_value(value, field)? else {
        return Ok(None);
    };
    let (host, port) = if let Some(rest) = value.strip_prefix('[') {
        let (host, port) = rest
            .split_once(']')
            .and_then(|(host, suffix)| suffix.strip_prefix(':').map(|port| (host, port)))
            .ok_or_else(|| format!("{field} must use host:port syntax"))?;
        if host.parse::<std::net::Ipv6Addr>().is_err() {
            return Err(format!("{field} has an invalid IPv6 host"));
        }
        (format!("[{host}]"), normalize_torrent_port(port, field)?)
    } else {
        let (host, port) = value
            .rsplit_once(':')
            .ok_or_else(|| format!("{field} must use host:port syntax"))?;
        if host.is_empty() || host.contains(':') || host.contains(['/', '\\', '@']) {
            return Err(format!("{field} has an invalid host"));
        }
        if url::Host::parse(host).is_err() {
            return Err(format!("{field} has an invalid host"));
        }
        (host.to_ascii_lowercase(), normalize_torrent_port(port, field)?)
    };
    if ipv6 && !host.starts_with('[') {
        return Err(format!("{field} must use an IPv6 host"));
    }
    if !ipv6 && host.starts_with('[') {
        return Err(format!("{field} must use an IPv4 or hostname host"));
    }
    Ok(Some(format!("{host}:{port}")))
}

pub(crate) fn normalize_torrent_dht_listen_addr6(
    value: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(value) = normalize_optional_torrent_network_value(value, "IPv6 DHT listen address")?
    else {
        return Ok(None);
    };
    let address = value
        .parse::<std::net::Ipv6Addr>()
        .map_err(|_| "IPv6 DHT listen address must be a valid IPv6 address".to_string())?;
    Ok(Some(address.to_string()))
}

pub(crate) fn normalize_torrent_lpd_interface(
    value: Option<&str>,
) -> Result<Option<String>, String> {
    normalize_optional_torrent_network_value(value, "Torrent LPD interface")
}

pub(crate) fn normalize_torrent_peer_id_prefix(
    value: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(value) = normalize_optional_torrent_network_value(value, "Torrent peer ID prefix")?
    else {
        return Ok(None);
    };
    if !value.is_ascii() || value.len() > MAX_TORRENT_PEER_ID_PREFIX_BYTES {
        return Err(format!(
            "Torrent peer ID prefix must be printable ASCII and at most {MAX_TORRENT_PEER_ID_PREFIX_BYTES} bytes"
        ));
    }
    Ok(Some(value))
}

pub(crate) fn normalize_torrent_peer_agent(
    value: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(value) = normalize_optional_torrent_network_value(value, "Torrent peer agent")?
    else {
        return Ok(None);
    };
    if value.len() > MAX_TORRENT_PEER_AGENT_LENGTH {
        return Err(format!(
            "Torrent peer agent must be at most {MAX_TORRENT_PEER_AGENT_LENGTH} bytes"
        ));
    }
    Ok(Some(value))
}

fn reorder_selected_queue_tasks(
    queue_tasks: &[QueuedTask],
    ids: &[String],
    target_index: usize,
) -> Option<Vec<QueuedTask>> {
    let selected_ids = ids.iter().collect::<HashSet<_>>();
    let selected_tasks = queue_tasks
        .iter()
        .filter(|task| selected_ids.contains(&task.id))
        .cloned()
        .collect::<Vec<_>>();
    if selected_tasks.is_empty() {
        return None;
    }

    let unselected_tasks = queue_tasks
        .iter()
        .filter(|task| !selected_ids.contains(&task.id))
        .cloned()
        .collect::<Vec<_>>();
    let insert_index = target_index.min(unselected_tasks.len());
    let mut reordered = Vec::with_capacity(queue_tasks.len());
    reordered.extend_from_slice(&unselected_tasks[..insert_index]);
    reordered.extend(selected_tasks);
    reordered.extend_from_slice(&unselected_tasks[insert_index..]);
    Some(reordered)
}

fn reorder_selected_queue_tasks_in_order(
    queue_tasks: &[QueuedTask],
    ids: &[String],
    target_index: usize,
) -> Option<Vec<QueuedTask>> {
    let selected_ids = ids.iter().collect::<HashSet<_>>();
    let mut seen_ids = HashSet::new();
    let selected_tasks = ids
        .iter()
        .filter(|id| seen_ids.insert(*id))
        .filter_map(|id| queue_tasks.iter().find(|task| task.id == *id))
        .cloned()
        .collect::<Vec<_>>();
    if selected_tasks.is_empty() {
        return None;
    }

    let unselected_tasks = queue_tasks
        .iter()
        .filter(|task| !selected_ids.contains(&task.id))
        .cloned()
        .collect::<Vec<_>>();
    let insert_index = target_index.min(unselected_tasks.len());
    let mut reordered = Vec::with_capacity(queue_tasks.len());
    reordered.extend_from_slice(&unselected_tasks[..insert_index]);
    reordered.extend(selected_tasks);
    reordered.extend_from_slice(&unselected_tasks[insert_index..]);
    Some(reordered)
}

type Aria2ControlLocks = Arc<StdMutex<HashMap<String, Arc<Mutex<()>>>>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Aria2GidMapping {
    pub id: String,
    pub epoch: u64,
    pub owner_revision: u64,
}

#[derive(Debug, Clone)]
struct Aria2MagnetHandoffState {
    parent_gid: String,
    epoch: u64,
    started_at: Instant,
}

#[derive(Debug, Clone)]
struct Aria2MagnetChildHandoff {
    gid: String,
    status: String,
    error: Option<String>,
    pending: Option<PendingAria2Outcome>,
}

#[derive(Debug, Clone)]
enum Aria2MagnetCompletionDisposition {
    /// This GID is a normal Torrent GID, or a magnet whose final GID already
    /// owns real files. The normal terminal path remains authoritative.
    NotMetadataParent,
    /// Aria2 has completed metadata acquisition but has not exposed the
    /// payload child yet. Keep the permit and mapping alive for reconciliation.
    Deferred,
    /// The payload child was validated and atomically adopted by Firelink.
    Adopted(Aria2MagnetChildHandoff),
    /// Aria2 exposed a metadata parent but never exposed a valid payload child
    /// before the bounded handoff deadline. Fail the download instead of
    /// claiming that metadata bytes are the requested payload.
    Failed(String),
}

#[derive(Clone, Copy, Debug)]
struct Aria2ConnectionOptions {
    epoch: u64,
    effective: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TorrentTelemetrySnapshot {
    pub uploaded_bytes: u64,
    pub seeded_seconds: u64,
}

#[derive(Debug, Clone)]
struct TorrentTelemetryState {
    gid: String,
    epoch: u64,
    last_upload_length: Option<u64>,
    uploaded_bytes: u64,
    seeded_seconds: u64,
    last_observed_at: Option<Instant>,
    last_was_seeding: bool,
}

impl TorrentTelemetryState {
    fn new(gid: &str, epoch: u64, now: Instant) -> Self {
        Self {
            gid: gid.to_string(),
            epoch,
            last_upload_length: None,
            uploaded_bytes: 0,
            seeded_seconds: 0,
            last_observed_at: Some(now),
            last_was_seeding: false,
        }
    }

    fn snapshot(&self) -> TorrentTelemetrySnapshot {
        TorrentTelemetrySnapshot {
            uploaded_bytes: self.uploaded_bytes,
            seeded_seconds: self.seeded_seconds,
        }
    }

    fn observe(
        &mut self,
        gid: &str,
        epoch: u64,
        upload_length: Option<u64>,
        is_seeding: bool,
        now: Instant,
    ) -> TorrentTelemetrySnapshot {
        if self.gid != gid || self.epoch != epoch {
            // A new GID or control epoch is a new daemon counter lifecycle.
            // Preserve Firelink totals, but never interpret the new counter
            // as a continuation of the old one.
            if self.last_was_seeding {
                if let Some(previous) = self.last_observed_at {
                    let seconds = now
                        .saturating_duration_since(previous)
                        .min(Duration::from_secs(MAX_TORRENT_SEED_ACCOUNTING_INTERVAL_SECS))
                        .as_secs();
                    self.seeded_seconds = self.seeded_seconds.saturating_add(seconds);
                }
            }
            self.gid = gid.to_string();
            self.epoch = epoch;
            self.last_upload_length = None;
            self.last_observed_at = Some(now);
            self.last_was_seeding = false;
        } else if self.last_was_seeding {
            if let Some(previous) = self.last_observed_at {
                let seconds = now
                    .saturating_duration_since(previous)
                    .min(Duration::from_secs(MAX_TORRENT_SEED_ACCOUNTING_INTERVAL_SECS))
                    .as_secs();
                self.seeded_seconds = self.seeded_seconds.saturating_add(seconds);
            }
        }

        if let Some(current) = upload_length {
            if let Some(previous) = self.last_upload_length {
                if current >= previous {
                    self.uploaded_bytes = self
                        .uploaded_bytes
                        .saturating_add(current.saturating_sub(previous));
                }
                // A decreased Aria2 counter is a daemon/lifecycle reset. The
                // current value becomes the new baseline, without adding it.
            }
            self.last_upload_length = Some(current);
        }
        self.last_observed_at = Some(now);
        self.last_was_seeding = is_seeding;
        self.snapshot()
    }
}

/// Owns one per-download control lock and removes its idle map entry when the
/// last operation for that download finishes.
pub struct Aria2ControlGuard {
    locks: Aria2ControlLocks,
    id: String,
    lock: Arc<Mutex<()>>,
    guard: Option<OwnedMutexGuard<()>>,
}

impl Drop for Aria2ControlGuard {
    fn drop(&mut self) {
        // Release the async mutex before inspecting Arc ownership. The map
        // entry and this guard are then the only strong references when no
        // waiter is pending, so the entry can be removed safely.
        self.guard.take();
        let mut locks = self.locks.lock().unwrap_or_else(|error| error.into_inner());
        let should_remove = locks.get(&self.id).is_some_and(|candidate| {
            Arc::ptr_eq(candidate, &self.lock) && Arc::strong_count(&self.lock) == 2
        });
        if should_remove {
            locks.remove(&self.id);
        }
    }
}

impl Aria2ControlGuard {
    /// Release this download's control lock while waiting for a worker that
    /// needs the same lock to publish its terminal result.
    pub(crate) fn release(&mut self) {
        self.guard.take();
    }

    /// Reacquire the same per-download lock after the worker acknowledgement.
    /// Keeping the original lock Arc prevents a second lock from being
    /// installed for this download while the guard is temporarily released.
    pub(crate) async fn reacquire(&mut self) {
        if self.guard.is_none() {
            self.guard = Some(self.lock.clone().lock_owned().await);
        }
    }
}

/// Outcome of an aria2 completion that arrived before its gid was stored.
/// Carries the outcome so the correct state emit survives the race.
#[derive(Debug, Clone)]
pub enum PendingOutcome {
    Complete,
    /// BitTorrent payload is complete, but Aria2 is still seeding. Keep the
    /// GID, ownership record, and queue permit until the final complete
    /// notification arrives.
    Seeding,
    Error(String),
}

#[derive(Debug, Clone)]
pub struct PendingAria2Outcome {
    pub outcome: PendingOutcome,
    pub progress: Option<DownloadStateProgress>,
}

impl PendingAria2Outcome {
    pub fn new(outcome: PendingOutcome) -> Self {
        Self {
            outcome,
            progress: None,
        }
    }
}

fn aria2_magnet_parent_has_metadata_file(status: &serde_json::Value) -> bool {
    status
        .get("files")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|files| {
            files.iter().any(|file| {
                file.get("path")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|path| path.starts_with("[METADATA]"))
            })
        })
}

fn aria2_magnet_parent_has_payload_file(status: &serde_json::Value) -> bool {
    status
        .get("files")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|files| {
            files.iter().any(|file| {
                file.get("path")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|path| !path.is_empty() && !path.starts_with("[METADATA]"))
            })
        })
}

fn aria2_magnet_followed_gids(
    status: &serde_json::Value,
    parent_gid: &str,
) -> Vec<String> {
    status
        .get("followedBy")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flat_map(|gids| gids.iter())
        .filter_map(serde_json::Value::as_str)
        .filter(|gid| {
            !gid.is_empty()
                && *gid != parent_gid
                && gid.len() <= 64
                && gid.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
        .take(MAX_ARIA2_MAGNET_FOLLOWED_GIDS)
        .map(str::to_string)
        .collect()
}

fn aria2_magnet_status_error(status: &serde_json::Value) -> String {
    let error_code = status
        .get("errorCode")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty());
    let error_message = status
        .get("errorMessage")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("aria2 magnet payload child ended unexpectedly");
    let message = match error_code {
        Some(code) => format!("aria2 error code {code}: {error_message}"),
        None => error_message.to_string(),
    };
    crate::redact_sensitive_text(&message)
}

fn is_direct_magnet_payload(payload: &SpawnPayload) -> bool {
    payload.is_torrent
        && !payload.torrent_verify_only
        && payload.torrent_path.is_none()
        && payload
            .url
            .trim_start()
            .get(..7)
            .is_some_and(|scheme| scheme.eq_ignore_ascii_case("magnet:"))
}

fn aria2_resolver_route_for_log(payload: &SpawnPayload) -> &'static str {
    if payload
        .proxy
        .as_deref()
        .is_some_and(|proxy| !proxy.trim().is_empty() && !proxy.eq_ignore_ascii_case("none"))
    {
        "configured"
    } else {
        "system"
    }
}

/// Result of recycling an aria2 transfer's connections. A refresh can race
/// with daemon completion or leave the transfer paused after an ambiguous
/// unpause failure, so callers must handle the verified daemon outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Aria2RefreshOutcome {
    Resumed,
    Paused,
    Complete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Aria2SeedControlOutcome {
    Resumed,
    Paused,
    Complete,
}

/// Result of rebuilding an aria2 job while retaining its partial file and
/// queue permit. `Refresh` is the compatibility path for test/alternate
/// spawners that do not own aria2's addUri options.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Aria2RecreateOutcome {
    NewGid(String),
    Complete,
    Refresh,
    /// The old daemon job is gone and the replacement could not be created.
    /// The queue manager must retire the stale mapping and surface a paused
    /// lifecycle so the next user resume can enqueue a fresh job.
    Unavailable(String),
}

fn aria2_recovery_should_rebuild_after_pause_error(status: &str) -> bool {
    status == "removed"
}

/// What kind of sidecar a queued task spawns. Drives which runner the
/// dispatcher invokes.
#[derive(Debug, Clone)]
pub enum TaskKind {
    Aria2,
    Aria2Resume { control_epoch: u64 },
    Media,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MediaTerminalOutcome {
    Completed,
    Cancelled,
    Failed,
}

/// Everything needed to start a sidecar, captured at enqueue time so the
/// dispatcher can spawn it later without round-tripping back to the frontend.
#[derive(Debug, Clone)]
pub struct QueuedTask {
    pub id: String,
    pub queue_id: String,
    pub kind: TaskKind,
    pub payload: SpawnPayload,
    /// Frontend lifecycle generation that owns this sidecar and its permit.
    /// Manual internal/test tasks use generation 0.
    pub lifecycle_generation: u64,
}

#[derive(Debug, Clone)]
struct QueuePermitOwnership {
    queue_id: String,
    lifecycle_generation: u64,
    active: bool,
}

#[derive(Clone, Debug)]
struct PendingOrderEntry {
    queue_id: String,
    ordinal: u64,
}

pub(crate) struct Aria2HandoffGuard {
    count: Arc<AtomicUsize>,
    notify: Arc<Notify>,
}

impl Aria2HandoffGuard {
    fn try_new(
        accepting: Arc<StdMutex<bool>>,
        count: Arc<AtomicUsize>,
        notify: Arc<Notify>,
    ) -> Option<Self> {
        let is_accepting = accepting.lock().unwrap_or_else(|error| error.into_inner());
        if !*is_accepting {
            return None;
        }
        count.fetch_add(1, Ordering::AcqRel);
        drop(is_accepting);
        Some(Self {
            count,
            notify,
        })
    }
}

impl Drop for Aria2HandoffGuard {
    fn drop(&mut self) {
        self.count.fetch_sub(1, Ordering::AcqRel);
        self.notify.notify_waiters();
    }
}

#[derive(Debug, Clone)]
struct SeedWaiter {
    id: String,
    queue_id: String,
    lifecycle_generation: u64,
}

#[derive(Debug, Default)]
struct SeedCapacityState {
    enabled: bool,
    max_concurrent: usize,
    owners: HashSet<String>,
    waiting: VecDeque<SeedWaiter>,
    starting: HashSet<String>,
}

#[derive(Debug, Clone, Copy)]
struct SeedBudget {
    remaining_minutes: Option<f64>,
    started_at: std::time::Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SeedAdmissionOutcome {
    Seeding,
    Waiting,
    Complete,
}

/// Args mirroring start_download / start_media_download. Kept untyped-loose
/// (String/Option) to match the existing command signatures exactly.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Aria2FallbackFlags {
    pub(crate) resolver_fallback: bool,
    pub(crate) disable_ipv6_fallback: bool,
    pub(crate) browser_ua_fallback: bool,
    pub(crate) http_403_fallback_used: bool,
    pub(crate) http_403_single_conn_fallback_used: bool,
    pub(crate) range_fallback_used: bool,
    pub(crate) ftp_pasv_fallback: bool,
    pub(crate) preflight_retries: u8,
}

pub enum Aria2ResumePermitHandle {
    Immediate(OwnedSemaphorePermit),
    Queued(tokio::sync::oneshot::Receiver<OwnedSemaphorePermit>),
}

#[derive(Debug, Clone, Default)]
pub struct SpawnPayload {
    pub url: String,
    pub destination: String,
    pub filename: String,
    pub connections: Option<i32>,
    pub speed_limit: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub sftp_host_key_md: Option<String>,
    pub headers: Option<String>,
    pub checksum: Option<String>,
    pub cookies: Option<String>,
    pub mirrors: Option<String>,
    pub user_agent: Option<String>,
    pub max_tries: Option<i32>,
    pub minimum_normal_download_speed_kib: u32,
    pub retry_not_found_errors: bool,
    pub adaptive_mirror_selection: bool,
    pub proxy: Option<String>,
    pub format_selector: Option<String>,
    pub media_options: Option<crate::media_options::MediaPostProcessOptions>,
    pub is_live: bool,
    pub decryption_config: Option<crate::media_options::MediaDecryptionConfig>,
    pub cookie_source: Option<String>,
    pub cookie_browser_profile: Option<String>,
    pub cookie_file: Option<String>,
    pub is_media: bool,
    pub is_torrent: bool,
    pub torrent_path: Option<String>,
    pub torrent_info_hash: Option<String>,
    pub torrent_file_indices: Option<Vec<u32>>,
    pub torrent_seed_time: Option<f64>,
    pub torrent_seed_ratio: Option<f64>,
    pub torrent_seed_remaining: Option<f64>,
    pub torrent_web_seeds: Option<Vec<crate::ipc::TorrentWebSeed>>,
    pub torrent_upload_limit: Option<String>,
    pub torrent_max_peers: Option<u32>,
    pub torrent_peer_speed_limit: Option<String>,
    pub torrent_check_integrity: bool,
    pub torrent_trackers: Option<String>,
    pub torrent_exclude_trackers: Option<String>,
    pub torrent_tracker_connect_timeout: Option<u32>,
    pub torrent_tracker_timeout: Option<u32>,
    pub torrent_tracker_interval: Option<u32>,
    pub torrent_stop_timeout: Option<u32>,
    pub torrent_prioritize_piece: Option<String>,
    pub torrent_remove_unselected_file: bool,
    pub torrent_encryption_policy: Option<String>,
    pub torrent_file_allocation: Option<String>,
    pub torrent_verify_only: bool,
    pub torrent_verify_restore_status: Option<String>,
    pub torrent_verified_length: Option<u64>,
}

/// A sidecar spawner. In production this calls the real aria2/yt-dlp
/// runners; in tests it is replaced with a fake that records calls and
/// optionally hangs to simulate a long-running download.
#[async_trait::async_trait]
pub trait SidecarSpawner: Send + Sync + 'static {
    /// Spawn an aria2 download. Returns the gid. Must return quickly (the
    /// permit is already parked before this is called).
    async fn add_uri(&self, id: &str, payload: &SpawnPayload) -> Result<String, String>;

    /// Force-remove an aria2 gid created by a retry that raced with user
    /// cancellation.
    async fn remove_uri(&self, gid: &str) -> Result<(), String>;

    /// Recycle the connections for an active aria2 transfer without changing
    /// its gid or releasing its queue permit. Production uses forcePause /
    /// unpause; test spawners can leave this unsupported.
    async fn refresh_uri(&self, _gid: &str) -> Result<Aria2RefreshOutcome, String> {
        Err("aria2 connection refresh is unavailable".to_string())
    }

    /// Rebuild an active aria2 job with the current payload/options. The
    /// partial file remains resumable because the production addUri path uses
    /// continue + always-resume. Alternate spawners may return `Refresh` to
    /// retain the older same-GID pause/unpause behavior.
    async fn recreate_uri(
        &self,
        _id: &str,
        _gid: &str,
        _payload: &SpawnPayload,
    ) -> Result<Aria2RecreateOutcome, String> {
        Ok(Aria2RecreateOutcome::Refresh)
    }

    /// Change one active aria2 transfer's runtime download cap. Media
    /// runners intentionally keep the default implementation: yt-dlp reads
    /// its limit only when the process starts.
    async fn set_download_speed_limit(
        &self,
        _gid: &str,
        _limit: Option<&str>,
    ) -> Result<(), String> {
        Err("live aria2 speed limits are unavailable".to_string())
    }

    /// Change one active BitTorrent transfer's runtime upload cap without
    /// replacing its GID or queue permit.
    async fn set_torrent_upload_limit(
        &self,
        _gid: &str,
        _limit: Option<&str>,
    ) -> Result<(), String> {
        Err("live torrent upload limits are unavailable".to_string())
    }

    /// Change the peer cap and low-speed peer expansion threshold without
    /// replacing the Torrent GID or queue permit.
    async fn set_torrent_peer_options(
        &self,
        _gid: &str,
        _max_peers: u32,
        _peer_speed_limit: &str,
    ) -> Result<(), String> {
        Err("live torrent peer options are unavailable".to_string())
    }

    /// Pause a completed Torrent before releasing its download permit to the
    /// Firelink-owned seed-slot pool.
    async fn pause_for_seed(&self, _gid: &str) -> Result<Aria2SeedControlOutcome, String> {
        Err("live Torrent seed-slot pausing is unavailable".to_string())
    }

    /// Resume a Torrent after a Firelink seed slot has been reserved.
    async fn resume_for_seed(&self, _gid: &str) -> Result<Aria2SeedControlOutcome, String> {
        Err("live Torrent seed-slot resuming is unavailable".to_string())
    }

    async fn get_torrent_file_uris(&self, _gid: &str) -> Result<Vec<(u32, Vec<String>)>, String> {
        Err("live Torrent web-seed inspection is unavailable".to_string())
    }

    async fn change_torrent_uris(
        &self,
        _gid: &str,
        _file_index: u32,
        _delete: &[String],
        _add: &[String],
    ) -> Result<(), String> {
        Err("live Torrent web-seed changes are unavailable".to_string())
    }

    /// Run a media download to completion. The permit is parked for the full
    /// duration; release is handled by QueueManager on the runner's exit.
    async fn run_media(
        &self,
        id: &str,
        payload: &SpawnPayload,
        lifecycle_generation: u64,
    ) -> Result<(), String>;
}

#[derive(Debug, Default)]
struct Aria2DispatchHoldState {
    daemon_recovery_held: bool,
    media_shutdown_held: bool,
    recovery_epoch: u64,
    permanent_startup_failure: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Aria2RecoveryHoldOutcome {
    Held,
    DaemonAlreadyRecovered,
    PermanentStartupFailure,
}

/// The centralized concurrency gatekeeper. One instance lives in AppState.
pub struct QueueManager<R: tauri::Runtime = tauri::Wry> {
    registered_ids: Mutex<HashSet<String>>,
    registered_lifecycle_generations: Mutex<HashMap<String, u64>>,
    enqueue_cancellations: Mutex<HashMap<String, u64>>,
    enqueue_generations: Mutex<HashMap<String, u64>>,
    pending: Mutex<VecDeque<QueuedTask>>,
    semaphore: Arc<Semaphore>,
    active_permits: Mutex<HashMap<String, OwnedSemaphorePermit>>,
    active_permit_generations: Mutex<HashMap<String, u64>>,
    active_kinds: Mutex<HashMap<String, TaskKind>>,
    /// Queue overrides are stored only for queues with an explicit limit.
    /// Missing entries inherit the global target capacity.
    queue_limits: Mutex<HashMap<String, usize>>,
    /// Queue-scoped leases used while a multi-row start request re-enqueues
    /// paused downloads. The lease prevents older pending rows from taking a
    /// newly freed slot before the selected block has been restored to order.
    queue_dispatch_holds: Mutex<HashMap<String, HashMap<String, Instant>>>,
    /// One entry represents either a queued dispatch reservation or an active
    /// transfer. Keeping both phases in one map makes queue-slot ownership
    /// exactly-once across the async addUri handoff.
    queue_permit_ownership: Mutex<HashMap<String, QueuePermitOwnership>>,
    /// Stable logical positions for pending tasks and selected tasks whose
    /// dispatch has not yet been accepted by the sidecar.
    pending_order_ordinals: Mutex<HashMap<(String, u64), PendingOrderEntry>>,
    next_pending_order_ordinal: Mutex<HashMap<String, u64>>,
    /// Aria2 operations admitted before shutdown that must finish or cancel
    /// before the daemon can stop. The gate and count make close/admission a
    /// single transition, including resume workers waiting for a permit.
    aria2_handoff_accepting: Arc<StdMutex<bool>>,
    aria2_handoff_count: Arc<AtomicUsize>,
    aria2_handoff_notify: Arc<Notify>,
    /// Serializes queue-slot selection with global permit acquisition and
    /// ownership transitions.
    admission_gate: Mutex<()>,
    /// Keeps pending Aria2 work queued while its daemon is offline or being
    /// recovered, or while media shutdown recovery is in progress. Media work
    /// uses a separate runner and remains admissible.
    aria2_dispatch_hold: StdMutex<Aria2DispatchHoldState>,
    aria2_socks_bridge: OnceCell<crate::socks_proxy::Aria2SocksBridge>,
    /// Prevents new enqueue/admission work after a system action has passed
    /// its final safety check. The flag is set while holding admission_gate so
    /// the check and the fence are one state transition.
    system_action_pending: AtomicBool,
    /// Last queue selected by the dispatcher. Selection starts after this
    /// queue when multiple queues have eligible work.
    dispatch_cursor: Mutex<Option<String>>,
    target_capacity: AtomicUsize,
    slots_to_retire: AtomicUsize,
    capacity_lock: StdMutex<()>,
    notify: Notify,
    /// Pending paused-GID Aria2 resume waiters routed through `self.pending`
    /// so paused resumes honor strict queue order and user reordering.
    aria2_pending_resume_waiters: StdMutex<HashMap<(String, u64), tokio::sync::oneshot::Sender<OwnedSemaphorePermit>>>,
    /// Firelink-owned seed capacity. Seeders keep the Aria2 GID and mapping
    /// alive, but release the download semaphore while they own a seed slot.
    seed_capacity: StdMutex<SeedCapacityState>,
    seed_budgets: StdMutex<HashMap<String, SeedBudget>>,
    /// Firelink lifetime Torrent upload/seed accounting. Raw Aria2 counters
    /// are scoped to the current GID and control epoch and never leave this
    /// process as durable state.
    torrent_telemetry: Mutex<HashMap<String, TorrentTelemetryState>>,
    torrent_moves: StdMutex<HashSet<String>>,
    torrent_move_cancellations: StdMutex<HashSet<String>>,

    /// aria2 gid -> download id map (shared with the WS poller).
    pub aria2_gids: Arc<std::sync::RwLock<HashMap<String, Aria2GidMapping>>>,

    /// gid -> buffered (id_placeholder, outcome) for completions that arrived
    /// before the gid was stored. Drained by `remember_gid`.
    pub pending_completion: Arc<Mutex<HashMap<String, (String, PendingAria2Outcome)>>>,
    /// Aria2 can emit onDownloadStart before addUri's response has been
    /// mapped to the Firelink download. Buffer that start marker until the
    /// current GID mapping is installed.
    pending_download_starts: Arc<Mutex<HashSet<String>>>,
    /// Aria2 can emit `onFileAllocationStart`/`Complete` on the WebSocket
    /// before `addUri`/`addTorrent` installs the GID mapping or before magnet
    /// child adoption. Buffer the latest state per GID until mapped.
    pending_allocation_ws: Mutex<HashMap<String, (bool, Instant)>>,
    /// Current Aria2 lifecycles whose files are expected to be preallocated.
    /// The generation fences late start/clear events from an older GID.
    aria2_allocation_pending: Mutex<HashMap<String, (u64, u64)>>,
    /// Monotonic timestamp of the most recent WebSocket `onFileAllocationStart`
    /// notification per download ID, fencing out earlier `tellActive` responses
    /// initiated before allocation started.
    aria2_allocation_ws_started_at: Mutex<HashMap<String, Instant>>,
    /// Monotonic timestamp of the most recent WebSocket `onFileAllocationComplete`
    /// notification per download ID, fencing out earlier `tellActive` responses
    /// carrying a stale `fileAllocationPending: true`.
    aria2_allocation_ws_completed_at: Mutex<HashMap<String, Instant>>,
    media_completed_generations: Mutex<HashMap<String, u64>>,
    /// Last media terminal outcome for each download. Keep it after queue
    /// ownership is released so a control command that was waiting for the
    /// worker can distinguish completion, failure, and cancellation.
    media_terminal_outcomes: Mutex<HashMap<String, (u64, MediaTerminalOutcome)>>,

    /// download id -> spawn payload for aria2 transient-error re-addUri retries.
    aria2_payloads: Mutex<HashMap<String, SpawnPayload>>,
    /// Attempt-scoped Aria2 connection options. The persisted payload keeps
    /// the user's requested count; this map records the effective count after
    /// range probing for the currently admitted attempt.
    aria2_connection_options: Mutex<HashMap<String, Aria2ConnectionOptions>>,
    /// Initial aria2 addUri handoffs that have not yet either published a GID
    /// or removed a stale late GID. Removal waits for these handoffs before
    /// deleting owned assets so a magnet cannot leave an orphaned output.
    aria2_dispatch_inflight: Mutex<HashMap<String, HashSet<u64>>>,
    aria2_dispatch_notify: Notify,

    /// The daemon-wide download cap currently applied to aria2. This mirrors
    /// successful RPC changes so the poller can avoid treating an intentional
    /// cap as a degraded connection pool.
    aria2_global_speed_limit: Arc<StdMutex<Option<String>>>,

    /// 0-based transient-error strike counter per aria2 download id.
    aria2_retry_strikes: Mutex<HashMap<String, usize>>,
    /// Per-download adaptive fallback flags (resolver, IPv6, 403 UA/1-conn, preflight).
    aria2_fallback_flags: Mutex<HashMap<String, Aria2FallbackFlags>>,

    /// Download ids whose aria2 retry loop must not create another job.
    aria2_retry_cancelled: Mutex<HashSet<String>>,
    /// Download ids with a retry worker currently sleeping or re-adding a gid.
    /// A duplicate aria2 error event must not create a second worker.
    aria2_retry_inflight: Mutex<HashMap<String, u64>>,
    /// The gid whose terminal event initiated each in-flight retry.
    aria2_retrying_gids: Mutex<HashSet<String>>,
    /// Gids whose terminal events must be ignored after a lifecycle transition.
    /// This is bounded so a long-lived daemon cannot grow the set indefinitely.
    aria2_ignored_gids: Mutex<VecDeque<String>>,
    /// Direct magnets have a short Aria2 metadata-parent handoff before the
    /// payload child becomes visible. Keep that observation bounded and
    /// lifecycle-scoped so a missing child cannot leak a permit forever.
    aria2_magnet_handoffs: Mutex<HashMap<String, Aria2MagnetHandoffState>>,
    /// Once a direct magnet's payload child is adopted, remember that child
    /// identity so terminal reconciliation does not request the full Aria2
    /// file list again for a potentially very large Torrent.
    aria2_magnet_payload_gids: Mutex<HashMap<String, Aria2GidMapping>>,
    /// Wakes retry backoff workers when a pause/remove action cancels them.
    aria2_retry_cancel_notify: Notify,

    /// Serializes control RPCs for one download (pause, resume, refresh, and
    /// retry handoff) without blocking control operations for other downloads.
    aria2_control_locks: Aria2ControlLocks,

    /// Serializes GID mapping transitions with early WebSocket event
    /// buffering. The RwLock protects individual map access; this lock makes
    /// map replacement, ignored-GID retirement, and pending-event draining a
    /// single state transition.
    aria2_gid_state: Mutex<()>,

    /// Monotonic per-download aria2 control generation. Long-running queued
    /// resume tasks capture this and abort when a later pause/remove wins.
    aria2_control_epochs: Mutex<HashMap<String, u64>>,
    /// Monotonic per-download mapping revision. Unlike the control epoch,
    /// this advances when Aria2 replaces a GID without resetting the
    /// connection-recovery budget for the active control epoch.
    aria2_owner_revisions: Mutex<HashMap<String, u64>>,

    /// Backend-owned power policy and active-transfer accounting.
    power_manager: Arc<PowerManager>,

    spawner: Arc<dyn SidecarSpawner>,
    app_handle: AppHandle<R>,
}

impl QueueManager<tauri::Wry> {
    /// Production constructor. Wired up in lib.rs setup().
    pub fn new(app_handle: AppHandle<tauri::Wry>, capacity: usize) -> Self {
        let spawner: Arc<dyn SidecarSpawner> = Arc::new(ProductionSpawner::new(app_handle.clone()));
        Self::test_new(app_handle, capacity, spawner)
    }
}

impl<R: tauri::Runtime> QueueManager<R> {
    /// Test-only constructor injecting a fake spawner.
    pub fn test_new(
        app_handle: AppHandle<R>,
        capacity: usize,
        spawner: Arc<dyn SidecarSpawner>,
    ) -> Self {
        Self {
            registered_ids: Mutex::new(HashSet::new()),
            registered_lifecycle_generations: Mutex::new(HashMap::new()),
            enqueue_cancellations: Mutex::new(HashMap::new()),
            enqueue_generations: Mutex::new(HashMap::new()),
            pending: Mutex::new(VecDeque::new()),
            semaphore: Arc::new(Semaphore::new(capacity)),
            active_permits: Mutex::new(HashMap::new()),
            active_permit_generations: Mutex::new(HashMap::new()),
            active_kinds: Mutex::new(HashMap::new()),
            queue_limits: Mutex::new(HashMap::new()),
            queue_dispatch_holds: Mutex::new(HashMap::new()),
            queue_permit_ownership: Mutex::new(HashMap::new()),
            pending_order_ordinals: Mutex::new(HashMap::new()),
            next_pending_order_ordinal: Mutex::new(HashMap::new()),
            aria2_handoff_accepting: Arc::new(StdMutex::new(true)),
            aria2_handoff_count: Arc::new(AtomicUsize::new(0)),
            aria2_handoff_notify: Arc::new(Notify::new()),
            admission_gate: Mutex::new(()),
            aria2_dispatch_hold: StdMutex::new(Aria2DispatchHoldState::default()),
            aria2_socks_bridge: OnceCell::new(),
            system_action_pending: AtomicBool::new(false),
            dispatch_cursor: Mutex::new(None),
            target_capacity: AtomicUsize::new(capacity),
            slots_to_retire: AtomicUsize::new(0),
            capacity_lock: StdMutex::new(()),
            notify: Notify::new(),
            aria2_pending_resume_waiters: StdMutex::new(HashMap::new()),
            seed_capacity: StdMutex::new(SeedCapacityState {
                enabled: false,
                max_concurrent: DEFAULT_TORRENT_MAX_CONCURRENT_SEEDS as usize,
                ..SeedCapacityState::default()
            }),
            seed_budgets: StdMutex::new(HashMap::new()),
            torrent_telemetry: Mutex::new(HashMap::new()),
            torrent_moves: StdMutex::new(HashSet::new()),
            torrent_move_cancellations: StdMutex::new(HashSet::new()),
            aria2_gids: Arc::new(std::sync::RwLock::new(HashMap::new())),
            pending_completion: Arc::new(Mutex::new(HashMap::new())),
            pending_download_starts: Arc::new(Mutex::new(HashSet::new())),
            pending_allocation_ws: Mutex::new(HashMap::new()),
            aria2_allocation_pending: Mutex::new(HashMap::new()),
            aria2_allocation_ws_started_at: Mutex::new(HashMap::new()),
            aria2_allocation_ws_completed_at: Mutex::new(HashMap::new()),
            media_completed_generations: Mutex::new(HashMap::new()),
            media_terminal_outcomes: Mutex::new(HashMap::new()),
            aria2_payloads: Mutex::new(HashMap::new()),
            aria2_connection_options: Mutex::new(HashMap::new()),
            aria2_dispatch_inflight: Mutex::new(HashMap::new()),
            aria2_dispatch_notify: Notify::new(),
            aria2_global_speed_limit: Arc::new(StdMutex::new(None)),
            aria2_retry_strikes: Mutex::new(HashMap::new()),
            aria2_fallback_flags: Mutex::new(HashMap::new()),
            aria2_retry_cancelled: Mutex::new(HashSet::new()),
            aria2_retry_inflight: Mutex::new(HashMap::new()),
            aria2_retrying_gids: Mutex::new(HashSet::new()),
            aria2_ignored_gids: Mutex::new(VecDeque::new()),
            aria2_magnet_handoffs: Mutex::new(HashMap::new()),
            aria2_magnet_payload_gids: Mutex::new(HashMap::new()),
            aria2_retry_cancel_notify: Notify::new(),
            aria2_control_locks: Arc::new(StdMutex::new(HashMap::new())),
            aria2_gid_state: Mutex::new(()),
            aria2_control_epochs: Mutex::new(HashMap::new()),
            aria2_owner_revisions: Mutex::new(HashMap::new()),
            power_manager: PowerManager::new(),
            spawner,
            app_handle,
        }
    }

    pub fn power_manager(&self) -> Arc<PowerManager> {
        Arc::clone(&self.power_manager)
    }

    /// Accept one lifecycle-fenced Aria2 status sample and return Firelink's
    /// monotonic lifetime counters. Poller callers must already have checked
    /// the mapping; the key and epoch checks here provide a second fence at
    /// the accounting owner itself.
    pub async fn observe_torrent_telemetry(
        &self,
        id: &str,
        gid: &str,
        epoch: u64,
        upload_length: Option<u64>,
        is_seeding: bool,
        now: Instant,
    ) -> TorrentTelemetrySnapshot {
        let mut telemetry = self.torrent_telemetry.lock().await;
        let state = telemetry
            .entry(id.to_string())
            .or_insert_with(|| TorrentTelemetryState::new(gid, epoch, now));
        state.observe(gid, epoch, upload_length, is_seeding, now)
    }

    /// Restore the durable Firelink totals before the first raw Aria2 sample
    /// for a download. Raw upload counters are intentionally not restored;
    /// the next observation establishes a fresh GID/epoch baseline.
    pub async fn hydrate_torrent_telemetry(
        &self,
        id: &str,
        uploaded_bytes: u64,
        seeded_seconds: u64,
    ) {
        let mut telemetry = self.torrent_telemetry.lock().await;
        let state = telemetry
            .entry(id.to_string())
            .or_insert_with(|| TorrentTelemetryState::new("", 0, Instant::now()));
        state.uploaded_bytes = state.uploaded_bytes.max(uploaded_bytes);
        state.seeded_seconds = state.seeded_seconds.max(seeded_seconds);
    }

    /// Clear the one-shot integrity override only for the still-current
    /// lifecycle. A normal user integrity preference is never changed here.
    pub async fn clear_torrent_relocation_check(&self, id: &str, epoch: u64) -> bool {
        if !self.is_aria2_control_epoch_current(id, epoch).await {
            return false;
        }
        let mut payloads = self.aria2_payloads.lock().await;
        let Some(payload) = payloads.get_mut(id) else {
            return false;
        };
        if !payload.is_torrent {
            return false;
        }
        payload.torrent_check_integrity = false;
        true
    }

    pub async fn begin_torrent_move(&self, id: &str) -> Result<(), String> {
        let _admission_gate = self.admission_gate.lock().await;
        if self.system_action_pending.load(Ordering::Acquire) {
            return Err("System action is already being performed".to_string());
        }
        let mut moves = self.torrent_moves.lock().expect("Torrent move lock poisoned");
        // Check after acquiring admission. Shutdown closes admission before
        // reading this same set, so neither side can miss the other.
        if self.aria2_shutdown_requested()
            || self.app_handle.try_state::<crate::updater::PendingAppUpdateState>()
                .is_some_and(|pending| pending.is_in_progress())
        {
            return Err("Cannot move Torrent data while Firelink is updating or shutting down.".to_string());
        }
        if moves.contains(id) {
            return Err("Torrent data is already being moved.".to_string());
        }
        self.torrent_move_cancellations
            .lock()
            .expect("Torrent move cancellation lock poisoned")
            .remove(id);
        moves.insert(id.to_string());
        Ok(())
    }

    pub fn cancel_torrent_move(&self, id: &str) {
        let moves = self.torrent_moves.lock().expect("Torrent move lock poisoned");
        if moves.contains(id) {
            self.torrent_move_cancellations
                .lock()
                .expect("Torrent move cancellation lock poisoned")
                .insert(id.to_string());
        }
    }

    pub fn torrent_move_cancelled(&self, id: &str) -> bool {
        self.torrent_move_cancellations
            .lock()
            .expect("Torrent move cancellation lock poisoned")
            .contains(id)
    }

    pub fn finish_torrent_move(&self, id: &str) {
        self.torrent_moves
            .lock()
            .expect("Torrent move lock poisoned")
            .remove(id);
        self.torrent_move_cancellations
            .lock()
            .expect("Torrent move cancellation lock poisoned")
            .remove(id);
    }

    pub fn has_torrent_moves(&self) -> bool {
        !self
            .torrent_moves
            .lock()
            .expect("Torrent move lock poisoned")
            .is_empty()
    }

    /// Drop counters after terminal cleanup/removal. Persisted lifetime
    /// totals remain owned by the DownloadItem row; this only removes raw
    /// process-local lifecycle state.
    pub async fn forget_torrent_telemetry(&self, id: &str) {
        self.torrent_telemetry.lock().await.remove(id);
    }

    pub fn app_handle(&self) -> AppHandle<R> {
        self.app_handle.clone()
    }

    pub fn set_power_preferences(
        &self,
        prevent_system_sleep: bool,
        prevent_display_sleep: bool,
    ) -> Result<(), String> {
        self.power_manager
            .set_preferences(prevent_system_sleep, prevent_display_sleep)
    }

    /// Apply the persisted seed policy to the live queue manager. Existing
    /// seeders are not paused when the setting changes; the new limit applies
    /// to the next seed admission and to waiting seeders.
    pub fn configure_seed_capacity(&self, enabled: bool, max_concurrent: u32) {
        let max_concurrent = normalize_torrent_max_concurrent_seeds(max_concurrent)
            .unwrap_or(DEFAULT_TORRENT_MAX_CONCURRENT_SEEDS) as usize;
        if let Ok(mut state) = self.seed_capacity.lock() {
            state.enabled = enabled;
            state.max_concurrent = max_concurrent;
            if enabled {
                if let Ok(budgets) = self.seed_budgets.lock() {
                    state.owners.extend(budgets.keys().cloned());
                }
            }
        }
        self.notify.notify_waiters();
    }

    fn seed_capacity_enabled(&self) -> bool {
        self.seed_capacity
            .lock()
            .map(|state| state.enabled)
            .unwrap_or(false)
    }

    fn seed_owner(&self, id: &str) -> bool {
        self.seed_capacity
            .lock()
            .map(|state| state.owners.contains(id))
            .unwrap_or(false)
    }

    pub fn is_seed_owner(&self, id: &str) -> bool {
        self.seed_owner(id)
    }

    fn seed_waiting(&self, id: &str) -> bool {
        self.seed_capacity.lock().map_or(false, |state| {
            state.waiting.iter().any(|waiter| waiter.id == id)
                || state.starting.contains(id)
        })
    }

    fn seed_starting(&self, id: &str) -> bool {
        self.seed_capacity
            .lock()
            .map_or(false, |state| state.starting.contains(id))
    }

    fn add_seed_waiter(&self, waiter: SeedWaiter) {
        if let Ok(mut state) = self.seed_capacity.lock() {
            if !state.owners.contains(&waiter.id)
                && !state.starting.contains(&waiter.id)
                && !state.waiting.iter().any(|candidate| candidate.id == waiter.id)
            {
                state.waiting.push_back(waiter);
            }
        }
        self.notify.notify_waiters();
    }

    fn reserve_seed_slot(&self, id: &str) -> bool {
        let Ok(mut state) = self.seed_capacity.lock() else {
            return false;
        };
        if state.owners.contains(id) {
            return true;
        }
        if !state.enabled || state.owners.len() >= state.max_concurrent {
            return false;
        }
        state.owners.insert(id.to_string());
        true
    }

    fn reserve_seed_waiter(&self) -> Option<SeedWaiter> {
        let Ok(mut state) = self.seed_capacity.lock() else {
            return None;
        };
        if state.enabled && state.owners.len() >= state.max_concurrent {
            return None;
        }
        let waiter = state.waiting.pop_front()?;
        state.owners.insert(waiter.id.clone());
        state.starting.insert(waiter.id.clone());
        Some(waiter)
    }

    fn finish_seed_start(&self, id: &str) {
        if let Ok(mut state) = self.seed_capacity.lock() {
            state.starting.remove(id);
        }
    }

    fn abandon_seed_start(&self, id: &str) {
        if let Ok(mut state) = self.seed_capacity.lock() {
            state.starting.remove(id);
            state.owners.remove(id);
        }
        self.notify.notify_waiters();
    }

    fn requeue_reserved_seed_waiter_front(&self, waiter: SeedWaiter) {
        if let Ok(mut state) = self.seed_capacity.lock() {
            state.starting.remove(&waiter.id);
            state.owners.remove(&waiter.id);
            if !state.waiting.iter().any(|existing| existing.id == waiter.id) {
                state.waiting.push_front(waiter);
            }
        }
    }

    /// Stop tracking a seed lifecycle. Returns `true` when an active seed owner
    /// was removed so callers can synchronize OS sleep-prevention assertions.
    pub fn release_seed_tracking(&self, id: &str) -> bool {
        let removed_owner = if let Ok(mut state) = self.seed_capacity.lock() {
            let removed = state.owners.remove(id);
            state.starting.remove(id);
            state.waiting.retain(|waiter| waiter.id != id);
            removed
        } else {
            false
        };
        if let Ok(mut budgets) = self.seed_budgets.lock() {
            budgets.remove(id);
        }
        self.notify.notify_waiters();
        removed_owner
    }

    pub fn is_waiting_to_seed(&self, id: &str) -> bool {
        self.seed_waiting(id)
    }

    pub fn wake_seed_waiters(&self) {
        self.notify.notify_waiters();
    }

    fn aria2_handoff_admission_closed(&self) -> bool {
        self.aria2_handoff_accepting
            .lock()
            .map(|accepting| !*accepting)
            .unwrap_or(true)
    }

    pub(crate) fn aria2_shutdown_requested(&self) -> bool {
        self.aria2_handoff_admission_closed()
            || self
                .app_handle
                .try_state::<crate::Aria2DaemonGuard>()
                .is_some_and(|guard| guard.is_shutting_down())
    }

    pub(crate) fn try_begin_aria2_handoff(&self) -> Option<Aria2HandoffGuard> {
        if self
            .app_handle
            .try_state::<crate::Aria2DaemonGuard>()
            .is_some_and(|guard| guard.is_shutting_down())
        {
            return None;
        }
        Aria2HandoffGuard::try_new(
            Arc::clone(&self.aria2_handoff_accepting),
            Arc::clone(&self.aria2_handoff_count),
            Arc::clone(&self.aria2_handoff_notify),
        )
    }

    /// Teardown commands (`pause_download`, `remove_download`) remain permitted
    /// during Phase 1 shutdown flush until `close_aria2_handoffs_for_shutdown`
    /// closes `aria2_handoff_accepting` before sidecar teardown.
    pub(crate) fn try_begin_aria2_teardown_handoff(&self) -> Option<Aria2HandoffGuard> {
        Aria2HandoffGuard::try_new(
            Arc::clone(&self.aria2_handoff_accepting),
            Arc::clone(&self.aria2_handoff_count),
            Arc::clone(&self.aria2_handoff_notify),
        )
    }

    pub(crate) fn close_aria2_handoffs_for_shutdown(&self) {
        // Hold `aria2_handoff_accepting` while clearing pending resume waiters
        // so `enqueue_and_wait_for_aria2_resume_permit` cannot insert a new
        // waiter after shutdown begins and deadlock shutdown waiting for its
        // Aria2HandoffGuard to drop.
        let mut accepting = self
            .aria2_handoff_accepting
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        *accepting = false;
        // Drop every pending paused-GID resume waiter so blocked resume tasks
        // unwind immediately and release their Aria2HandoffGuard before exit.
        self.aria2_pending_resume_waiters
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
        drop(accepting);
        self.aria2_handoff_notify.notify_waiters();
        self.notify.notify_waiters();
    }

    pub(crate) async fn has_in_flight_work_for_shutdown(&self) -> bool {
        !self.active_permits.lock().await.is_empty()
            || !self.aria2_dispatch_inflight.lock().await.is_empty()
            || self.has_active_or_waiting_seeds()
    }

    pub(crate) async fn wait_for_aria2_handoff(&self) -> Option<Aria2HandoffGuard> {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self
                .app_handle
                .try_state::<crate::Aria2DaemonGuard>()
                .is_some_and(|guard| guard.is_shutting_down())
            {
                if self
                    .app_handle
                    .try_state::<crate::Aria2DaemonGuard>()
                    .is_some_and(|guard| guard.exit_allowed())
                {
                    return None;
                }
                notified.await;
                continue;
            }
            if let Some(handoff) = self.try_begin_aria2_handoff() {
                return Some(handoff);
            }
            if self
                .app_handle
                .try_state::<crate::Aria2DaemonGuard>()
                .is_some_and(|guard| guard.exit_allowed())
            {
                return None;
            }
            if let Some(delay) = self.next_queue_dispatch_hold_delay().await {
                tokio::select! {
                    _ = notified => {}
                    _ = tokio::time::sleep(delay) => {}
                }
            } else {
                notified.await;
            }
        }
    }

    pub(crate) fn notify_aria2_exit_allowed(&self) {
        self.aria2_handoff_notify.notify_waiters();
        self.notify.notify_waiters();
    }

    async fn record_seed_started(&self, id: &str) {
        let remaining_minutes = self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .and_then(|payload| {
                payload
                    .torrent_seed_remaining
                    .or(payload.torrent_seed_time)
                    .filter(|minutes| minutes.is_finite() && *minutes > 0.0)
            });
        if let Ok(mut budgets) = self.seed_budgets.lock() {
            budgets.insert(
                id.to_string(),
                SeedBudget {
                    remaining_minutes,
                    started_at: std::time::Instant::now(),
                },
            );
        }
    }

    /// Persist the remaining time in the in-memory payload before a seeder is
    /// parked or manually paused. The frontend persistence path receives the
    /// same value through the WaitingToSeed event and can restore it after a
    /// restart.
    pub async fn capture_seed_remaining(&self, id: &str) -> Option<f64> {
        let remaining = self.seed_budgets.lock().ok().and_then(|mut budgets| {
            let budget = budgets.get_mut(id)?;
            let elapsed = budget.started_at.elapsed().as_secs_f64() / 60.0;
            budget.remaining_minutes.map(|minutes| (minutes - elapsed).max(0.0))
        });
        if let Some(remaining) = remaining {
            if let Some(payload) = self.aria2_payloads.lock().await.get_mut(id) {
                payload.torrent_seed_time = Some(remaining);
                payload.torrent_seed_remaining = Some(remaining);
            }
        }
        remaining
    }

    async fn release_download_permit_for_seed(&self, id: &str) {
        let _admission_gate = self.admission_gate.lock().await;
        let removed = self.active_permits.lock().await.remove(id).is_some();
        self.active_permit_generations.lock().await.remove(id);
        self.queue_permit_ownership.lock().await.remove(id);
        if removed {
            self.notify.notify_waiters();
        }
        drop(_admission_gate);
        if removed {
            self.sync_power_activity().await;
        }
    }

    async fn admit_seed_after_completion(&self, id: &str) -> SeedAdmissionOutcome {
        if self.seed_owner(id) {
            return SeedAdmissionOutcome::Seeding;
        }
        if self.seed_waiting(id) {
            return SeedAdmissionOutcome::Waiting;
        }
        if self.reserve_seed_slot(id) {
            self.release_download_permit_for_seed(id).await;
            self.record_seed_started(id).await;
            return SeedAdmissionOutcome::Seeding;
        }

        let Some(gid) = self.aria2_gid_for_download(id) else {
            return SeedAdmissionOutcome::Seeding;
        };
        match self.spawner.pause_for_seed(&gid).await {
            Ok(Aria2SeedControlOutcome::Paused) => {
                self.record_seed_started(id).await;
                let remaining = self.capture_seed_remaining(id).await;
                let ownership = self.queue_permit_ownership.lock().await.get(id).cloned();
                let lifecycle_generation = ownership
                    .as_ref()
                    .map(|ownership| ownership.lifecycle_generation)
                    .or(self.registered_lifecycle_generation(id).await)
                    .unwrap_or_default();
                self.release_download_permit_for_seed(id).await;
                self.add_seed_waiter(SeedWaiter {
                    id: id.to_string(),
                    queue_id: ownership
                        .as_ref()
                        .map(|ownership| ownership.queue_id.clone())
                        .unwrap_or_else(|| "main".to_string()),
                    lifecycle_generation,
                });
                let _ = remaining;
                SeedAdmissionOutcome::Waiting
            }
            Ok(Aria2SeedControlOutcome::Complete) => SeedAdmissionOutcome::Complete,
            Ok(Aria2SeedControlOutcome::Resumed) | Err(_) => {
                // An ambiguous pause must retain the download permit and GID;
                // treating the transfer as a live seeder is the conservative
                // choice until the next daemon status event resolves it.
                self.reserve_seed_slot_even_if_full(id);
                self.record_seed_started(id).await;
                SeedAdmissionOutcome::Seeding
            }
        }
    }

    fn reserve_seed_slot_even_if_full(&self, id: &str) {
        if let Ok(mut state) = self.seed_capacity.lock() {
            state.owners.insert(id.to_string());
        }
    }

    pub(crate) async fn enter_shutdown_terminal_work(
        &self,
    ) -> Result<Option<crate::ShutdownTerminalLease>, ()> {
        let Some(app_state) = self.app_handle.try_state::<crate::AppState>() else {
            return Ok(None);
        };
        Arc::clone(&app_state.shutdown_terminal_barrier)
            .enter()
            .await
            .map(Some)
            .ok_or(())
    }

    async fn emit_waiting_to_seed(&self, id: &str, remaining: Option<f64>) {
        use tauri::Emitter;
        let Some(gid) = self.aria2_gid_for_download(id) else {
            return;
        };
        let Some(mapping) = self.aria2_gid_mapping(&gid) else {
            return;
        };
        let lifecycle_generation = self
            .registered_lifecycle_generation(id)
            .await
            .unwrap_or_default();
        if !self.is_aria2_control_epoch_current(id, mapping.epoch).await
            || !self.is_current_aria2_gid_mapping(&gid, &mapping)
        {
            return;
        }
        let event = DownloadStateEvent::waiting_to_seed(id, remaining).with_aria2_owner(
            &gid,
            lifecycle_generation,
            mapping.epoch,
            mapping.owner_revision,
        );
        let _ = self.app_handle.emit(
            "download-state",
            event,
        );
    }

    async fn try_start_waiting_seed(self: &Arc<Self>) -> bool {
        if self.system_action_pending.load(Ordering::Acquire) {
            return false;
        }
        let Some(handoff_guard) = self.try_begin_aria2_handoff() else {
            return false;
        };
        let Some(waiter) = self.reserve_seed_waiter() else {
            return false;
        };
        if self.system_action_pending.load(Ordering::Acquire) {
            self.requeue_reserved_seed_waiter_front(waiter);
            return false;
        }
        let manager = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            manager.resume_waiting_seed(waiter, handoff_guard).await;
        });
        true
    }

    async fn resume_waiting_seed(
        self: Arc<Self>,
        waiter: SeedWaiter,
        _handoff_guard: Aria2HandoffGuard,
    ) {
        let id = waiter.id.clone();
        let Some(gid) = self.aria2_gid_for_download(&id) else {
            self.abandon_seed_start(&id);
            self.sync_power_activity().await;
            return;
        };
        if !self
            .is_registered_generation_or_legacy(&id, waiter.lifecycle_generation)
            .await
            || !self.seed_waiting(&id)
            || !matches!(self.active_kind(&id).await, Some(TaskKind::Aria2))
        {
            self.abandon_seed_start(&id);
            if self.removal_requested(&id) { self.release_seed_tracking(&id); }
            self.sync_power_activity().await;
            return;
        }
        let control_epoch = self.current_aria2_control_epoch(&id).await;
        if self.aria2_shutdown_requested() {
            let _control_guard = self.acquire_aria2_control(&id).await;
            let is_removing = self.removal_requested(&id);
            let still_waiting = self
                .is_registered_generation_or_legacy(&id, waiter.lifecycle_generation)
                .await
                && self.seed_waiting(&id)
                && matches!(self.active_kind(&id).await, Some(TaskKind::Aria2))
                && !is_removing;
            self.abandon_seed_start(&id);
            if still_waiting {
                self.add_seed_waiter(waiter);
            } else if is_removing {
                self.release_seed_tracking(&id);
            }
            return;
        }
        let _terminal_work = match self.enter_shutdown_terminal_work().await {
            Ok(terminal_work) => terminal_work,
            Err(()) => {
                self.abandon_seed_start(&id);
                return;
            }
        };
        let _control_guard = self.acquire_aria2_control(&id).await;
        if self
            .app_handle
            .try_state::<crate::Aria2DaemonGuard>()
            .is_some_and(|guard| guard.is_shutting_down())
        {
            self.abandon_seed_start(&id);
            self.add_seed_waiter(waiter);
            return;
        }
        if !self
            .is_registered_generation_or_legacy(&id, waiter.lifecycle_generation)
            .await
            || !self.seed_waiting(&id)
            || !matches!(self.active_kind(&id).await, Some(TaskKind::Aria2))
            || self.aria2_gid_for_download(&id).as_deref() != Some(gid.as_str())
            || !self.is_aria2_control_epoch_current(&id, control_epoch).await
            || self.removal_requested(&id)
        {
            self.abandon_seed_start(&id);
            if self.removal_requested(&id) { self.release_seed_tracking(&id); }
            return;
        }
        let epoch = self.next_aria2_control_epoch(&id).await;
        let owner_revision = self.current_aria2_owner_revision(&id).await;
        if !self
            .rebind_aria2_gid_epoch(&id, &gid, epoch, owner_revision)
            .await
        {
            self.abandon_seed_start(&id);
            return;
        }
        match self.spawner.resume_for_seed(&gid).await {
            Ok(Aria2SeedControlOutcome::Resumed) => {
                if !self.is_aria2_control_epoch_current(&id, epoch).await
                    || !self.is_current_aria2_gid_mapping(
                        &gid,
                        &Aria2GidMapping {
                            id: id.clone(),
                            epoch,
                            owner_revision,
                        },
                    )
                {
                    let _ = self.spawner.pause_for_seed(&gid).await;
                    self.abandon_seed_start(&id);
                    return;
                }
                self.record_seed_started(&id).await;
                self.finish_seed_start(&id);
                self.emit_aria2_state_with_owner(
                    &id,
                    DownloadStatus::Seeding,
                    &gid,
                    epoch,
                    waiter.lifecycle_generation,
                    owner_revision,
                )
                .await;
            }
            Ok(Aria2SeedControlOutcome::Complete) => {
                self.finish_seed_start(&id);
                self.apply_completion_locked_with_progress_unfenced(
                    &id,
                    PendingOutcome::Complete,
                    None,
                )
                .await;
            }
            Ok(Aria2SeedControlOutcome::Paused) => {
                let remaining = self.capture_seed_remaining(&id).await;
                self.release_download_permit_for_seed(&id).await;
                self.finish_seed_start(&id);
                self.abandon_seed_start(&id);
                self.add_seed_waiter(SeedWaiter {
                    id: id.clone(),
                    queue_id: waiter.queue_id,
                    lifecycle_generation: waiter.lifecycle_generation,
                });
                self.emit_waiting_to_seed(&id, remaining).await;
            }
            Err(error) => {
                // An unverified unpause still owns the seed slot. Aria2 may
                // already be active even though status could not be verified.
                // Keep the item fenced in the starting state and retry the
                // status-verified control until the daemon or a newer
                // lifecycle resolves it.
                log::warn!(
                    "Torrent seed resume [{}] could not be verified; retaining seed ownership: {}",
                    id,
                    error
                );
                self.emit_waiting_to_seed(&id, None).await;
                let retry_waiter = SeedWaiter {
                    id: id.clone(),
                    queue_id: waiter.queue_id.clone(),
                    lifecycle_generation: waiter.lifecycle_generation,
                };
                let manager = Arc::clone(&self);
                tauri::async_runtime::spawn(async move {
                    manager
                        .retry_ambiguous_seed_resume(retry_waiter, gid, epoch, owner_revision)
                        .await;
                });
            }
        }
    }

    async fn retry_ambiguous_seed_resume(
        self: Arc<Self>,
        waiter: SeedWaiter,
        gid: String,
        epoch: u64,
        owner_revision: u64,
    ) {
        let mut delay = Duration::from_millis(250);
        loop {
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                _ = self.notify.notified() => {}
            }

            if self
                .app_handle
                .try_state::<crate::Aria2DaemonGuard>()
                .is_some_and(|guard| guard.exit_allowed())
            {
                return;
            }
            if self
                .app_handle
                .try_state::<crate::Aria2DaemonGuard>()
                .is_some_and(|guard| guard.is_shutting_down())
            {
                continue;
            }

            let Some(_handoff_guard) = self.wait_for_aria2_handoff().await else {
                return;
            };

            let terminal_work = match self.enter_shutdown_terminal_work().await {
                Ok(terminal_work) => terminal_work,
                Err(()) => return,
            };

            let _control_guard = self.acquire_aria2_control(&waiter.id).await;
            if self.aria2_shutdown_requested() {
                drop(_control_guard);
                drop(terminal_work);
                continue;
            }
            let lifecycle_current = self
                .is_registered_generation_or_legacy(&waiter.id, waiter.lifecycle_generation)
                .await
                && self.seed_starting(&waiter.id)
                && matches!(self.active_kind(&waiter.id).await, Some(TaskKind::Aria2))
                && self.aria2_gid_for_download(&waiter.id).as_deref() == Some(gid.as_str())
                && self.is_aria2_control_epoch_current(&waiter.id, epoch).await
                && self.is_current_aria2_gid_mapping(
                    &gid,
                    &Aria2GidMapping {
                        id: waiter.id.clone(),
                        epoch,
                        owner_revision,
                    },
                );
            if !lifecycle_current {
                return;
            }

            match self.spawner.resume_for_seed(&gid).await {
                Ok(Aria2SeedControlOutcome::Resumed) => {
                    if !self.is_aria2_control_epoch_current(&waiter.id, epoch).await
                        || !self.is_current_aria2_gid_mapping(
                            &gid,
                            &Aria2GidMapping {
                                id: waiter.id.clone(),
                                epoch,
                                owner_revision,
                            },
                        )
                    {
                        let _ = self.spawner.pause_for_seed(&gid).await;
                        self.abandon_seed_start(&waiter.id);
                        self.sync_power_activity().await;
                        return;
                    }
                    self.record_seed_started(&waiter.id).await;
                    self.finish_seed_start(&waiter.id);
                    self.sync_power_activity().await;
                    self.emit_aria2_state_with_owner(
                        &waiter.id,
                        DownloadStatus::Seeding,
                        &gid,
                        epoch,
                        waiter.lifecycle_generation,
                        owner_revision,
                    )
                    .await;
                    return;
                }
                Ok(Aria2SeedControlOutcome::Complete) => {
                    self.finish_seed_start(&waiter.id);
                    self.apply_completion_locked_with_progress_unfenced(
                        &waiter.id,
                        PendingOutcome::Complete,
                        None,
                    )
                        .await;
                    return;
                }
                Ok(Aria2SeedControlOutcome::Paused) => {
                    let remaining = self.capture_seed_remaining(&waiter.id).await;
                    self.finish_seed_start(&waiter.id);
                    self.abandon_seed_start(&waiter.id);
                    self.sync_power_activity().await;
                    self.add_seed_waiter(SeedWaiter {
                        id: waiter.id.clone(),
                        queue_id: waiter.queue_id.clone(),
                        lifecycle_generation: waiter.lifecycle_generation,
                    });
                    self.emit_waiting_to_seed(&waiter.id, remaining).await;
                    return;
                }
                Err(error) => {
                    log::warn!(
                        "Torrent seed resume [{}] remains unverified; retaining seed ownership: {}",
                        waiter.id,
                        error
                    );
                    delay = (delay * 2).min(Duration::from_secs(5));
                }
            }
        }
    }

    fn has_active_or_waiting_seeds(&self) -> bool {
        self.seed_capacity.lock().is_ok_and(|state| {
            !state.owners.is_empty() || !state.starting.is_empty() || !state.waiting.is_empty()
        })
    }

    pub(crate) async fn sync_power_activity(&self) {
        if self.system_action_pending.load(Ordering::Acquire) {
            self.power_manager.set_active_transfer_count(0);
            return;
        }
        let active_permits = self.active_permits.lock().await;
        let separate_seed_owners = self.seed_capacity.lock().map_or(0, |state| {
            state
                .owners
                .iter()
                .filter(|id| !active_permits.contains_key(id.as_str()))
                .count()
        });
        let active_transfers = active_permits.len() + separate_seed_owners;
        drop(active_permits);
        self.power_manager
            .set_active_transfer_count(active_transfers);
    }

    /// Current pending order, as id list. Returned by move_in_queue.
    pub async fn pending_order(&self, queue_id: Option<&str>) -> Vec<String> {
        self.pending
            .lock()
            .await
            .iter()
            .filter(|task| queue_id.is_none_or(|queue_id| task.queue_id == queue_id))
            .map(|t| t.id.clone())
            .collect()
    }

    async fn ensure_pending_order_ordinal(&self, task: &QueuedTask) -> u64 {
        let key = (task.id.clone(), task.lifecycle_generation);
        let mut ordinals = self.pending_order_ordinals.lock().await;
        if let Some(entry) = ordinals.get(&key) {
            return entry.ordinal;
        }
        let mut next_ordinals = self.next_pending_order_ordinal.lock().await;
        let next = next_ordinals.entry(task.queue_id.clone()).or_default();
        *next = next.saturating_add(1);
        let ordinal = *next;
        ordinals.insert(
            key,
            PendingOrderEntry {
                queue_id: task.queue_id.clone(),
                ordinal,
            },
        );
        ordinal
    }

    async fn forget_pending_order_ordinal(&self, id: &str, lifecycle_generation: u64) {
        self.pending_order_ordinals
            .lock()
            .await
            .remove(&(id.to_string(), lifecycle_generation));
    }

    /// Rebuild current pending order into the existing logical slots for this
    /// queue. Selected dispatches stay in their slots, so a manual reorder
    /// remains effective when one of those dispatches later returns to pending.
    async fn refresh_pending_order_ordinals(
        &self,
        queue_id: &str,
        reordered_pending_tasks: &[QueuedTask],
    ) {
        let mut ordinals = self.pending_order_ordinals.lock().await;
        let pending_keys = reordered_pending_tasks
            .iter()
            .map(|task| (task.id.clone(), task.lifecycle_generation))
            .collect::<HashSet<_>>();
        let mut logical_keys = ordinals
            .iter()
            .filter_map(|(key, entry)| {
                (entry.queue_id == queue_id).then_some((entry.ordinal, key.clone()))
            })
            .collect::<Vec<_>>();
        logical_keys.sort_by_key(|(ordinal, _)| *ordinal);

        let mut reordered = reordered_pending_tasks.iter().map(|task| {
            (task.id.clone(), task.lifecycle_generation)
        });
        let mut next_logical_keys = Vec::with_capacity(logical_keys.len().max(pending_keys.len()));
        for (_, key) in logical_keys {
            if pending_keys.contains(&key) {
                if let Some(reordered_key) = reordered.next() {
                    next_logical_keys.push(reordered_key);
                }
            } else {
                next_logical_keys.push(key);
            }
        }
        next_logical_keys.extend(reordered);

        let mut next_ordinals = self.next_pending_order_ordinal.lock().await;
        let next = next_ordinals.entry(queue_id.to_string()).or_default();
        for key in next_logical_keys {
            *next = next.saturating_add(1);
            if let Some(entry) = ordinals.get_mut(&key) {
                entry.ordinal = *next;
            }
        }
    }

    fn stable_pending_insert_index(
        pending: &VecDeque<QueuedTask>,
        task: &QueuedTask,
        ordinal: u64,
        fallback_index: usize,
        order_ordinals: &HashMap<(String, u64), PendingOrderEntry>,
    ) -> usize {
        let mut lower_bound = 0;
        let mut upper_bound = pending.len();
        for (index, candidate) in pending.iter().enumerate() {
            if candidate.queue_id != task.queue_id {
                continue;
            }
            let key = (candidate.id.clone(), candidate.lifecycle_generation);
            let Some(candidate_entry) = order_ordinals.get(&key) else {
                continue;
            };
            if candidate_entry.ordinal <= ordinal {
                lower_bound = index + 1;
            } else {
                upper_bound = index;
                break;
            }
        }
        let lower_bound = lower_bound.min(upper_bound);
        fallback_index.clamp(lower_bound, upper_bound)
    }

    /// Temporarily remove one not-yet-admitted task while a caller performs a
    /// lifecycle-safe reconfiguration. The admission gate prevents the
    /// dispatcher from popping the same task between the caller's validation
    /// and mutation of its payload.
    pub async fn take_pending_task(&self, id: &str) -> Option<(usize, QueuedTask)> {
        let _admission_gate = self.admission_gate.lock().await;
        let mut pending = self.pending.lock().await;
        let index = pending
            .iter()
            .position(|task| task.id == id && !matches!(task.kind, TaskKind::Aria2Resume { .. }))?;
        pending.remove(index).map(|task| (index, task))
    }

    /// Restore a task removed by `take_pending_task`, preserving its queue
    /// position even when another queue's work was admitted meanwhile.
    pub async fn restore_pending_task(&self, index: usize, task: QueuedTask) {
        let _admission_gate = self.admission_gate.lock().await;
        let mut ordinals = self.pending_order_ordinals.lock().await;
        let key = (task.id.clone(), task.lifecycle_generation);
        let ordinal = if let Some(entry) = ordinals.get(&key) {
            entry.ordinal
        } else {
            let mut next_ordinals = self.next_pending_order_ordinal.lock().await;
            let next = next_ordinals.entry(task.queue_id.clone()).or_default();
            *next = (*next).saturating_add(1);
            let ordinal = *next;
            ordinals.insert(
                key,
                PendingOrderEntry {
                    queue_id: task.queue_id.clone(),
                    ordinal,
                },
            );
            ordinal
        };
        let mut pending = self.pending.lock().await;
        let insert_at = Self::stable_pending_insert_index(&pending, &task, ordinal, index, &ordinals);
        pending.insert(insert_at, task);
        drop(pending);
        drop(ordinals);
        self.notify.notify_one();
    }

    /// Explicitly release a backend registry id (e.g. on un-resumable false paths, removals, or detach).
    pub async fn release_registered_id(&self, id: &str) {
        self.registered_ids.lock().await.remove(id);
        self.registered_lifecycle_generations.lock().await.remove(id);
        self.pending_order_ordinals
            .lock()
            .await
            .retain(|(download_id, _), _| download_id != id);
        // A released lifecycle cannot be resumed by a delayed retry worker.
        // Epoch checks remain the authoritative guard; removing this marker
        // prevents terminal downloads from accumulating cancellation entries.
        self.aria2_retry_cancelled.lock().await.remove(id);
        let seed_removed = self.release_seed_tracking(id);
        self.notify.notify_waiters();
        if seed_removed {
            self.sync_power_activity().await;
        }
    }

    pub async fn is_registered(&self, id: &str) -> bool {
        self.registered_ids.lock().await.contains(id)
    }

    pub async fn registered_lifecycle_generation(&self, id: &str) -> Option<u64> {
        self.registered_lifecycle_generations
            .lock()
            .await
            .get(id)
            .copied()
    }

    async fn is_registered_generation(&self, id: &str, generation: u64) -> bool {
        self.registered_lifecycle_generations
            .lock()
            .await
            .get(id)
            .copied()
            == Some(generation)
    }

    async fn is_registered_generation_or_legacy(&self, id: &str, generation: u64) -> bool {
        self.is_registered_generation(id, generation).await
            || (generation == 0
                && self.registered_lifecycle_generation(id).await.is_none()
                && self.is_registered(id).await)
    }

    pub(crate) async fn release_registered_id_for_generation(&self, id: &str, generation: u64) {
        let released = {
            let mut registered = self.registered_ids.lock().await;
            let mut generations = self.registered_lifecycle_generations.lock().await;
            if generations.get(id).copied() == Some(generation) {
                registered.remove(id);
                generations.remove(id);
                true
            } else {
                false
            }
        };
        if released {
            self.forget_pending_order_ordinal(id, generation).await;
            self.aria2_retry_cancelled.lock().await.remove(id);
            let seed_removed = self.release_seed_tracking(id);
            self.notify.notify_waiters();
            if seed_removed {
                self.sync_power_activity().await;
            }
        }
    }

    /// Synchronize a live Aria2 download's lifecycle generation when resuming
    /// its existing GID. Returns `Err(())` if a newer cancellation has already
    /// superseded the requested generation so a stale resume cannot unpause a
    /// freshly re-paused transfer.
    pub async fn sync_resumed_lifecycle_generation(
        &self,
        id: &str,
        requested_generation: Option<u64>,
    ) -> Result<u64, ()> {
        let effective = {
            let cancellations = self.enqueue_cancellations.lock().await;
            let mut generations = self.enqueue_generations.lock().await;
            let mut registered = self.registered_lifecycle_generations.lock().await;
            let current = registered.get(id).copied().unwrap_or_default();
            if let Some(requested) = requested_generation {
                if cancellations
                    .get(id)
                    .is_some_and(|cancelled| *cancelled >= requested)
                {
                    return Err(());
                }
                if requested > current {
                    registered.insert(id.to_string(), requested);
                    generations
                        .entry(id.to_string())
                        .and_modify(|seen| *seen = (*seen).max(requested))
                        .or_insert(requested);
                    requested
                } else {
                    current
                }
            } else {
                current
            }
        };
        self.clear_aria2_allocation(id).await;
        Ok(effective)
    }

    /// Reject an in-flight enqueue generation if a newer UI action supersedes it.
    pub async fn cancel_enqueue_generation(&self, id: &str, generation: u64) {
        let mut cancellations = self.enqueue_cancellations.lock().await;
        cancellations
            .entry(id.to_string())
            .and_modify(|current| *current = (*current).max(generation))
            .or_insert(generation);
    }

    /// Return a generation newer than every observed or cancelled enqueue for
    /// an internally-created lifecycle. The caller still passes this value to
    /// `reserve_enqueue_generation`, which performs the atomic ownership and
    /// cancellation checks before the enqueue is committed.
    pub async fn next_enqueue_generation(&self, id: &str) -> Result<u64, String> {
        let cancellations = self.enqueue_cancellations.lock().await;
        let generations = self.enqueue_generations.lock().await;
        let previous_generation = generations.get(id).copied().unwrap_or_default();
        let cancelled_generation = cancellations.get(id).copied().unwrap_or_default();
        previous_generation
            .max(cancelled_generation)
            .checked_add(1)
            .ok_or_else(|| "Download lifecycle generation exhausted".to_string())
    }

    /// Atomically reserve an ID after rejecting cancelled or replayed generations.
    /// The returned watermark must be passed to `rollback_enqueue_reservation`
    /// if ownership registration fails before the task is committed.
    pub async fn reserve_enqueue_generation(
        &self,
        id: &str,
        generation: u64,
    ) -> Result<Option<u64>, String> {
        if self.app_handle.try_state::<crate::Aria2DaemonGuard>()
            .is_some_and(|guard| guard.is_shutting_down())
        {
            return Err("Firelink is preparing to exit".to_string());
        }
        let cancellations = self.enqueue_cancellations.lock().await;
        if cancellations
            .get(id)
            .is_some_and(|cancelled| *cancelled >= generation)
        {
            return Err("Download enqueue was superseded by a newer user action".to_string());
        }
        let mut generations = self.enqueue_generations.lock().await;
        let previous_generation = generations.get(id).copied();
        if previous_generation.is_some_and(|seen| seen >= generation) {
            return Err("Download enqueue was superseded by a newer user action".to_string());
        }

        let mut registered = self.registered_ids.lock().await;
        if registered.contains(id) {
            return Err("Duplicate task".to_string());
        }
        registered.insert(id.to_string());
        self.registered_lifecycle_generations
            .lock()
            .await
            .insert(id.to_string(), generation);
        generations.insert(id.to_string(), generation);
        drop(registered);
        drop(generations);
        drop(cancellations);
        Ok(previous_generation)
    }

    pub async fn rollback_enqueue_reservation(
        &self,
        id: &str,
        generation: u64,
        previous_generation: Option<u64>,
    ) {
        let mut generations = self.enqueue_generations.lock().await;
        let mut registered = self.registered_ids.lock().await;
        if generations.get(id).copied() != Some(generation) {
            return;
        }
        registered.remove(id);
        self.registered_lifecycle_generations.lock().await.remove(id);
        match previous_generation {
            Some(previous) => {
                generations.insert(id.to_string(), previous);
            }
            None => {
                generations.remove(id);
            }
        }
    }

    pub async fn commit_reserved_enqueue(
        &self,
        task: QueuedTask,
        generation: u64,
        previous_generation: Option<u64>,
    ) -> Result<(), String> {
        self.commit_reserved_enqueue_with_finalizer(task, generation, previous_generation, || async {
            Ok(())
        })
        .await
    }

    /// Commit an enqueue and its final durable admission marker as one
    /// dispatcher-visible boundary. The task is placed in the pending list
    /// before the finalizer runs, but the admission gate stays held so the
    /// dispatcher cannot pop it until the finalizer succeeds. If the
    /// finalizer fails, the task is removed before any worker can observe it.
    pub async fn commit_reserved_enqueue_with_finalizer<F, Fut>(
        &self,
        mut task: QueuedTask,
        generation: u64,
        previous_generation: Option<u64>,
        finalizer: F,
    ) -> Result<(), String>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<(), String>>,
    {
        let id = task.id.clone();
        let _admission_gate = self.admission_gate.lock().await;
        if self.app_handle.try_state::<crate::Aria2DaemonGuard>()
            .is_some_and(|guard| guard.is_shutting_down())
        {
            self.rollback_enqueue_reservation(&id, generation, previous_generation)
                .await;
            return Err("Firelink is preparing to exit".to_string());
        }
        if self.system_action_pending.load(Ordering::Acquire) {
            self.rollback_enqueue_reservation(&id, generation, previous_generation)
                .await;
            return Err("System action is already being performed".to_string());
        }
        if self
            .registered_lifecycle_generation(&id)
            .await
            .is_none_or(|registered| registered != generation)
        {
            self.rollback_enqueue_reservation(&id, generation, previous_generation)
                .await;
            return Err("Download enqueue reservation is no longer current".to_string());
        }
        {
            let cancellations = self.enqueue_cancellations.lock().await;
            if cancellations
                .get(&id)
                .is_some_and(|cancelled| *cancelled >= generation)
            {
                self.rollback_enqueue_reservation(&id, generation, previous_generation)
                    .await;
                return Err("Download enqueue was superseded by a newer user action".to_string());
            }
        }
        task.lifecycle_generation = generation;
        self.ensure_pending_order_ordinal(&task).await;
        self.pending.lock().await.push_back(task);

        if let Err(error) = finalizer().await {
            let mut pending = self.pending.lock().await;
            pending.retain(|candidate| {
                !(candidate.id == id && candidate.lifecycle_generation == generation)
            });
            drop(pending);
            self.forget_pending_order_ordinal(&id, generation).await;
            self.rollback_enqueue_reservation(&id, generation, previous_generation)
                .await;
            return Err(error);
        }

        // The finalizer can yield while shutdown or a newer user action begins.
        // Resolve those races before retiring terminal evidence from a prior
        // lifecycle, while the admission gate still keeps the pending task
        // invisible to the dispatcher.
        let cancellations = self.enqueue_cancellations.lock().await;
        let admission_error = {
            let shutdown_guard = self.app_handle.try_state::<crate::Aria2DaemonGuard>();
            let _shutdown_admission = shutdown_guard
                .as_ref()
                .map(|guard| guard.lock_enqueue_admission());

            if cancellations
                .get(&id)
                .is_some_and(|cancelled| *cancelled >= generation)
            {
                Some("Download enqueue was superseded by a newer user action".to_string())
            } else if shutdown_guard
                .as_ref()
                .is_some_and(|guard| guard.is_shutting_down())
            {
                Some("Firelink is preparing to exit".to_string())
            } else {
                self.clear_shutdown_completion_journal(&id).err()
            }
        };
        drop(cancellations);
        if let Some(error) = admission_error {
            let mut pending = self.pending.lock().await;
            pending.retain(|candidate| {
                !(candidate.id == id && candidate.lifecycle_generation == generation)
            });
            drop(pending);
            self.forget_pending_order_ordinal(&id, generation).await;
            self.rollback_enqueue_reservation(&id, generation, previous_generation)
                .await;
            return Err(error);
        }

        // A committed replacement owns a new lifecycle. Retire terminal
        // evidence from the prior generation only after admission can no
        // longer roll back.
        self.clear_media_terminal_state(&id).await;
        use tauri::Emitter;
        let event = DownloadStateEvent::new(id, DownloadStatus::Queued)
            .with_lifecycle_generation(generation);
        let _ = self.app_handle.emit("download-state", event);
        self.notify.notify_one();
        Ok(())
    }

    /// Atomically checks the generation watermark before registering a task.
    pub async fn push_with_generation(
        &self,
        task: QueuedTask,
        generation: u64,
    ) -> Result<(), String> {
        let id = task.id.clone();
        let previous_generation = self.reserve_enqueue_generation(&id, generation).await?;
        if let Err(error) = self
            .commit_reserved_enqueue(task, generation, previous_generation)
            .await
        {
            self.rollback_enqueue_reservation(&id, generation, previous_generation)
                .await;
            return Err(error);
        }
        Ok(())
    }

    /// Enqueue a task without a frontend lifecycle token. This is retained for
    /// internal/test callers and still gets replay protection at generation 0.
    pub async fn push(&self, task: QueuedTask) -> Result<(), String> {
        self.push_with_generation(task, 0).await
    }

    /// Replace the explicit per-queue concurrency overrides. A missing queue
    /// entry inherits the global limit; every effective queue limit is capped
    /// by the global target at admission time.
    pub async fn replace_queue_limits(
        &self,
        limits: Vec<(String, Option<usize>)>,
    ) -> Result<(), String> {
        let mut next = HashMap::with_capacity(limits.len());
        for (queue_id, limit) in limits {
            let queue_id = queue_id.trim();
            if queue_id.is_empty() {
                return Err("Queue id cannot be empty".to_string());
            }
            if next.contains_key(queue_id) {
                return Err(format!("Duplicate queue id '{queue_id}'"));
            }
            if let Some(limit) = limit {
                if !(1..=MAX_QUEUE_CONCURRENT).contains(&limit) {
                    return Err(format!(
                        "Queue concurrency must be between 1 and {MAX_QUEUE_CONCURRENT}"
                    ));
                }
                next.insert(queue_id.to_string(), limit);
            }
        }

        let _admission_gate = self.admission_gate.lock().await;
        *self.queue_limits.lock().await = next;
        self.notify.notify_waiters();
        Ok(())
    }

    /// Begin a bounded queue-scoped dispatch hold for a multi-row start
    /// operation. Other queues remain eligible while this queue is held.
    pub async fn begin_queue_dispatch_hold(&self, queue_id: &str) -> Result<String, String> {
        let queue_id = queue_id.trim();
        if queue_id.is_empty() {
            return Err("Queue id cannot be empty".to_string());
        }

        let _admission_gate = self.admission_gate.lock().await;
        if self.system_action_pending.load(Ordering::Acquire) {
            return Err("System action is already being performed".to_string());
        }
        let now = Instant::now();
        let token = uuid::Uuid::new_v4().simple().to_string();
        let mut holds = self.queue_dispatch_holds.lock().await;
        let queue_holds = holds.entry(queue_id.to_string()).or_default();
        queue_holds.retain(|_, expires_at| *expires_at > now);
        queue_holds.insert(token.clone(), now + QUEUE_START_BATCH_HOLD_LEASE);
        Ok(token)
    }

    /// Renew a live start-batch lease. An expired token cannot be resurrected;
    /// the caller must stop relying on its queue-order guarantee in that case.
    pub async fn renew_queue_dispatch_hold(&self, queue_id: &str, token: &str) -> bool {
        let _admission_gate = self.admission_gate.lock().await;
        let queue_id = queue_id.trim();
        if queue_id.is_empty() {
            return false;
        }
        let now = Instant::now();
        let mut holds = self.queue_dispatch_holds.lock().await;
        let Some(queue_holds) = holds.get_mut(queue_id) else {
            return false;
        };
        let Some(expires_at) = queue_holds.get_mut(token) else {
            return false;
        };
        if *expires_at <= now {
            queue_holds.remove(token);
            if queue_holds.is_empty() {
                holds.remove(queue_id);
            }
            return false;
        }
        *expires_at = now + QUEUE_START_BATCH_HOLD_LEASE;
        true
    }

    /// Release only the lease named by `token`, so late cleanup from an older
    /// start request cannot release a newer request's hold.
    pub async fn end_queue_dispatch_hold(&self, queue_id: &str, token: &str) -> bool {
        let _admission_gate = self.admission_gate.lock().await;
        let queue_id = queue_id.trim();
        if queue_id.is_empty() {
            return false;
        }
        let mut holds = self.queue_dispatch_holds.lock().await;
        let removed = holds
            .get_mut(queue_id)
            .is_some_and(|queue_holds| queue_holds.remove(token).is_some());
        if holds.get(queue_id).is_some_and(HashMap::is_empty) {
            holds.remove(queue_id);
        }
        drop(holds);
        drop(_admission_gate);
        if removed {
            self.notify.notify_waiters();
        }
        removed
    }

    async fn active_queue_dispatch_holds(&self) -> HashSet<String> {
        let now = Instant::now();
        let mut holds = self.queue_dispatch_holds.lock().await;
        holds.retain(|_, queue_holds| {
            queue_holds.retain(|_, expires_at| *expires_at > now);
            !queue_holds.is_empty()
        });
        holds.keys().cloned().collect()
    }

    async fn next_queue_dispatch_hold_delay(&self) -> Option<Duration> {
        let now = Instant::now();
        // Do not prune expired leases here. `try_admit_next_task` already
        // prunes them while checking eligibility. A lease can expire between
        // that check and this deadline calculation; retaining its deadline
        // yields a zero-duration wake so the dispatcher retries admission
        // instead of waiting forever with no notification pending.
        let holds = self.queue_dispatch_holds.lock().await;
        holds
            .values()
            .flat_map(HashMap::values)
            .min()
            .map(|expires_at| expires_at.saturating_duration_since(now))
    }

    pub async fn next_aria2_control_epoch(&self, id: &str) -> u64 {
        let mut epochs = self.aria2_control_epochs.lock().await;
        let epoch = epochs.get(id).copied().unwrap_or_default().wrapping_add(1);
        epochs.insert(id.to_string(), epoch);
        drop(epochs);
        self.next_aria2_owner_revision(id).await;
        self.cancel_pending_aria2_resume_waiters(id).await;
        self.notify.notify_waiters();
        epoch
    }

    async fn cancel_pending_aria2_resume_waiters(&self, id: &str) {
        let _admission_gate = self.admission_gate.lock().await;
        self.aria2_pending_resume_waiters
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|(download_id, _), _| download_id != id);
        let mut pending = self.pending.lock().await;
        pending.retain(|task| {
            !(task.id == id && matches!(task.kind, TaskKind::Aria2Resume { .. }))
        });
    }

    /// Advance the presentation owner sequence without changing the control
    /// epoch. GID replacement uses this so recovery-budget accounting remains
    /// scoped to its existing control epoch.
    pub async fn next_aria2_owner_revision(&self, id: &str) -> u64 {
        let mut revisions = self.aria2_owner_revisions.lock().await;
        let revision = revisions
            .get(id)
            .copied()
            .unwrap_or_default()
            .checked_add(1)
            .expect("Aria2 owner revision exhausted");
        revisions.insert(id.to_string(), revision);
        revision
    }

    pub async fn current_aria2_owner_revision(&self, id: &str) -> u64 {
        self.aria2_owner_revisions
            .lock()
            .await
            .get(id)
            .copied()
            .unwrap_or_default()
    }

    pub async fn is_aria2_control_epoch_current(&self, id: &str, epoch: u64) -> bool {
        self.aria2_control_epochs
            .lock()
            .await
            .get(id)
            .copied()
            .unwrap_or_default()
            == epoch
    }

    pub async fn current_aria2_control_epoch(&self, id: &str) -> u64 {
        self.aria2_control_epochs
            .lock()
            .await
            .get(id)
            .copied()
            .unwrap_or_default()
    }

    pub async fn is_aria2_retry_cancelled(&self, id: &str) -> bool {
        self.aria2_retry_cancelled.lock().await.contains(id)
    }

    /// Serialize control RPCs for one download while allowing unrelated
    /// downloads to pause, resume, or refresh concurrently.
    pub async fn acquire_aria2_control(&self, id: &str) -> Aria2ControlGuard {
        let lock = {
            let mut locks = self
                .aria2_control_locks
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            Arc::clone(
                locks
                    .entry(id.to_string())
                    .or_insert_with(|| Arc::new(Mutex::new(()))),
            )
        };
        let guard = lock.clone().lock_owned().await;
        Aria2ControlGuard {
            locks: Arc::clone(&self.aria2_control_locks),
            id: id.to_string(),
            lock,
            guard: Some(guard),
        }
    }

    pub async fn has_aria2_retry_state(&self, id: &str) -> bool {
        self.aria2_retry_strikes.lock().await.contains_key(id)
    }

    pub async fn aria2_retry_strike(&self, id: &str) -> usize {
        self.aria2_retry_strikes
            .lock()
            .await
            .get(id)
            .copied()
            .unwrap_or_default()
    }

    pub async fn aria2_requested_connections(&self, id: &str) -> Option<i32> {
        self.aria2_payloads
            .lock()
            .await
            .get(id)
            .and_then(|payload| {
                if payload.is_torrent {
                    None
                } else {
                    payload.connections
                }
            })
            .map(clamp_download_connections)
    }

    pub async fn set_aria2_connection_options(
        &self,
        id: &str,
        epoch: u64,
        effective: i32,
    ) {
        let mut options = self.aria2_connection_options.lock().await;
        if options
            .get(id)
            .is_some_and(|current| current.epoch > epoch)
        {
            return;
        }
        options.insert(
            id.to_string(),
            Aria2ConnectionOptions {
                epoch,
                effective: clamp_download_connections(effective),
            },
        );
    }

    pub async fn aria2_effective_connections(&self, id: &str, epoch: u64) -> Option<i32> {
        self.aria2_connection_options
            .lock()
            .await
            .get(id)
            .filter(|options| options.epoch == epoch)
            .map(|options| options.effective)
    }

    pub async fn aria2_torrent_seeding_requested(&self, id: &str) -> bool {
        self.aria2_payloads
            .lock()
            .await
            .get(id)
            .is_some_and(torrent_seeding_requested)
    }

    /// Whether a currently seeding Torrent owns the Firelink permit that
    /// allows seed-time accounting. Separate seed slots require explicit
    /// ownership; legacy single-pool mode keeps the transfer permit live.
    pub async fn aria2_torrent_seed_permit_owned(&self, id: &str) -> bool {
        if self.seed_capacity_enabled() {
            self.seed_owner(id)
        } else {
            self.aria2_torrent_seeding_requested(id).await
        }
    }

    pub async fn aria2_is_torrent(&self, id: &str) -> bool {
        self.aria2_payloads
            .lock()
            .await
            .get(id)
            .is_some_and(|payload| payload.is_torrent)
    }

    /// Return only the bounded number of tracker endpoints associated with a
    /// live Torrent. The endpoint values and managed metadata path never leave
    /// this method; callers use the count for redacted diagnostics only.
    pub async fn aria2_torrent_tracker_count(&self, id: &str) -> Option<usize> {
        let payload = self.aria2_payloads.lock().await.get(id).cloned()?;
        if !payload.is_torrent {
            return None;
        }

        let mut count = payload
            .torrent_trackers
            .as_deref()
            .map(|trackers| {
                trackers
                    .split(',')
                    .filter(|tracker| !tracker.trim().is_empty())
                    .take(256)
                    .count()
            });

        if payload
            .url
            .trim_start()
            .to_ascii_lowercase()
            .starts_with("magnet:")
        {
            let magnet_count = crate::torrent::magnet_tracker_count(&payload.url).ok()?;
            count = Some(count.unwrap_or_default().saturating_add(magnet_count));
        }

        if let Some(torrent_path) = payload.torrent_path.as_deref() {
            let path = crate::torrent::validate_managed_torrent_path(
                &self.app_handle,
                id,
                torrent_path,
            )
            .ok()?;
            let bytes = crate::torrent::read_bounded_torrent_bytes(&path).await.ok()?;
            let metadata = crate::torrent::torrent_details_from_bytes(&bytes).ok()?;
            count = Some(count.unwrap_or_default().saturating_add(metadata.trackers.len()));
        }

        count.map(|value| value.min(256))
    }

    pub async fn aria2_is_torrent_verification(&self, id: &str) -> bool {
        self.aria2_payloads
            .lock()
            .await
            .get(id)
            .is_some_and(|payload| payload.torrent_verify_only)
    }

    async fn capture_torrent_verification_evidence(&self, id: &str) {
        if !self.aria2_is_torrent_verification(id).await {
            return;
        }
        let Some(gid) = self.aria2_gid_for_download(id) else {
            return;
        };
        let Some(mapping) = self.aria2_gid_mapping(&gid) else {
            return;
        };
        let Some(state) = self.app_handle.try_state::<crate::AppState>() else {
            return;
        };
        let port = state.aria2_port.load(std::sync::atomic::Ordering::Relaxed);
        let secret = state.aria2_secret.clone();
        drop(state);
        let Ok(status) = crate::rpc_call(
            port,
            &secret,
            "aria2.tellStatus",
            serde_json::json!([gid, ["status", "totalLength", "verifiedLength", "verifyIntegrityPending"]]),
        )
        .await else {
            return;
        };
        if !self.is_current_aria2_gid_mapping(&gid, &mapping)
            || !self
                .is_aria2_control_epoch_current(id, mapping.epoch)
                .await
        {
            return;
        }
        let status_name = status.get("status").and_then(|value| value.as_str());
        let total = status
            .get("totalLength")
            .and_then(|value| value.as_str().and_then(|value| value.parse::<u64>().ok()).or_else(|| value.as_u64()));
        let verified = status
            .get("verifiedLength")
            .and_then(|value| value.as_str().and_then(|value| value.parse::<u64>().ok()).or_else(|| value.as_u64()));
        let pending = status
            .get("verifyIntegrityPending")
            .is_some_and(|value| value.as_bool() == Some(true) || value.as_str() == Some("true"));
        if let Some(total) = Self::complete_torrent_verification_length(
            status_name,
            pending,
            total,
            verified,
        ) {
            self.record_torrent_verified_length(id, mapping.epoch, total)
                .await;
        }
    }

    fn complete_torrent_verification_length(
        status: Option<&str>,
        verify_pending: bool,
        total: Option<u64>,
        verified: Option<u64>,
    ) -> Option<u64> {
        if matches!(status, Some("complete" | "active" | "waiting"))
            && !verify_pending
        {
            return verified
                .zip(total)
                .filter(|(verified, total)| verified >= total)
                .map(|(_, total)| total);
        }
        None
    }

    pub async fn record_torrent_verified_length(&self, id: &str, epoch: u64, length: u64) {
        if !self.is_aria2_control_epoch_current(id, epoch).await {
            return;
        }
        if let Some(payload) = self.aria2_payloads.lock().await.get_mut(id) {
            if payload.torrent_verify_only {
                let current = payload.torrent_verified_length.unwrap_or(0);
                payload.torrent_verified_length = Some(current.max(length));
            }
        }
    }

    async fn torrent_metadata_for_payload(
        &self,
        id: &str,
        payload: &SpawnPayload,
    ) -> Result<crate::torrent::ParsedTorrent, String> {
        let path = payload
            .torrent_path
            .as_deref()
            .ok_or_else(|| "Torrent metadata is unavailable for web-seed management".to_string())?;
        let path = crate::torrent::validate_managed_torrent_path(&self.app_handle, id, path)?;
        let bytes = crate::torrent::read_bounded_torrent_bytes(&path)
            .await
            .map_err(|error| format!("could not read cached Torrent metadata: {error}"))?;
        crate::torrent::parse_for_transfer(&bytes, payload.torrent_info_hash.as_deref())
    }

    async fn torrent_files_for_payload(
        &self,
        id: &str,
        payload: &SpawnPayload,
    ) -> Result<Vec<crate::ipc::TorrentFile>, String> {
        Ok(self.torrent_metadata_for_payload(id, payload).await?.files)
    }

    fn torrent_baseline_web_seed_pairs(
        &self,
        payload: &SpawnPayload,
        metadata: &crate::torrent::ParsedTorrent,
    ) -> Result<HashSet<TorrentWebSeedPair>, String> {
        let mut sources = metadata.web_seeds.clone();
        sources.extend(normalize_torrent_mirror_uris(payload.mirrors.as_deref())?);
        expand_torrent_web_seed_sources(&sources, metadata)
    }

    async fn current_torrent_mapping(
        &self,
        id: &str,
    ) -> Result<(String, Aria2GidMapping), String> {
        if !self.is_registered(id).await || !matches!(self.active_kind(id).await, Some(TaskKind::Aria2)) {
            return Err("download is not an active Aria2 Torrent".to_string());
        }
        let gid = self
            .aria2_gid_for_download(id)
            .ok_or_else(|| "active Torrent transfer has no GID".to_string())?;
        let mapping = self
            .aria2_gid_mapping(&gid)
            .ok_or_else(|| "active Torrent transfer has no current GID mapping".to_string())?;
        if mapping.id != id || !self.is_aria2_control_epoch_current(id, mapping.epoch).await {
            return Err("Torrent lifecycle changed before web-seed inspection".to_string());
        }
        Ok((gid, mapping))
    }

    pub async fn get_aria2_torrent_web_seeds_locked(
        &self,
        id: &str,
        _control_guard: &Aria2ControlGuard,
    ) -> Result<Vec<crate::ipc::TorrentWebSeed>, String> {
        let payload = self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| "Torrent retry payload is unavailable".to_string())?;
        let files = self.torrent_files_for_payload(id, &payload).await?;
        let desired = normalize_torrent_web_seeds(payload.torrent_web_seeds.as_deref(), &files)?;
        let (gid, mapping) = self.current_torrent_mapping(id).await?;
        let current = normalize_aria2_torrent_file_uris(
            self.spawner.get_torrent_file_uris(&gid).await?,
            &files,
        )?;
        if !self.is_aria2_control_epoch_current(id, mapping.epoch).await
            || !self.is_current_aria2_gid_mapping(&gid, &mapping)
        {
            return Err("Torrent lifecycle changed while reading web seeds".to_string());
        }
        let expected = expand_torrent_web_seeds(&desired, &files)?;
        if expected.iter().any(|(file_index, uri)| {
            !current
                .get(file_index)
                .is_some_and(|uris| uris.contains(uri))
        }) {
            return Err("Aria2 web-seed state differs from Firelink's persisted state".to_string());
        }
        Ok(desired
            .into_iter()
            .filter(|seed| {
                expand_torrent_web_seed_uri(seed, &files).ok().is_some_and(|uri| {
                    current
                        .get(&seed.file_index)
                        .is_some_and(|uris| uris.contains(&uri))
                })
            })
            .collect())
    }

    pub async fn normalize_aria2_torrent_web_seeds_locked(
        &self,
        id: &str,
        seeds: &[crate::ipc::TorrentWebSeed],
        _control_guard: &Aria2ControlGuard,
    ) -> Result<Vec<crate::ipc::TorrentWebSeed>, String> {
        let payload = self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| "Torrent retry payload is unavailable".to_string())?;
        let files = self.torrent_files_for_payload(id, &payload).await?;
        normalize_torrent_web_seeds(Some(seeds), &files)
    }

    async fn rollback_torrent_web_seed_changes(
        &self,
        id: &str,
        gid: &str,
        mapping: &Aria2GidMapping,
        changes: &[(u32, Vec<String>, Vec<String>)],
    ) -> bool {
        if !self.is_aria2_control_epoch_current(id, mapping.epoch).await
            || !self.is_current_aria2_gid_mapping(gid, mapping)
        {
            return false;
        }
        let mut restored = true;
        for (file_index, delete, add) in changes.iter().rev() {
            if let Err(error) = self
                .spawner
                .change_torrent_uris(gid, *file_index, add, delete)
                .await
            {
                restored = false;
                log::warn!(
                    "Torrent web-seed rollback [{}] failed for gid {} file {}: {}",
                    id,
                    gid,
                    file_index,
                    error
                );
            }
        }
        restored
    }

    async fn restore_torrent_web_seed_payload_if_current(
        &self,
        id: &str,
        gid: &str,
        mapping: &Aria2GidMapping,
        old_payload: &SpawnPayload,
    ) {
        if self.is_aria2_control_epoch_current(id, mapping.epoch).await
            && self.is_current_aria2_gid_mapping(gid, mapping)
        {
            if let Some(payload) = self.aria2_payloads.lock().await.get_mut(id) {
                payload.torrent_web_seeds = old_payload.torrent_web_seeds.clone();
            }
        }
    }

    pub async fn set_aria2_torrent_web_seeds_locked(
        &self,
        id: &str,
        seeds: Vec<crate::ipc::TorrentWebSeed>,
        _control_guard: &Aria2ControlGuard,
    ) -> Result<
        (
            Vec<crate::ipc::TorrentWebSeed>,
            Vec<crate::ipc::TorrentWebSeed>,
        ),
        String,
    > {
        let old_payload = self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| "Torrent retry payload is unavailable".to_string())?;
        let metadata = self.torrent_metadata_for_payload(id, &old_payload).await?;
        let files = metadata.files.clone();
        let desired = normalize_torrent_web_seeds(Some(&seeds), &files)?;
        let old = normalize_torrent_web_seeds(old_payload.torrent_web_seeds.as_deref(), &files)?;
        let (gid, mapping) = self.current_torrent_mapping(id).await?;
        let mut current = normalize_aria2_torrent_file_uris(
            self.spawner.get_torrent_file_uris(&gid).await?,
            &files,
        )?;
        let old_expanded = expand_torrent_web_seeds(&old, &files)?;
        let new_expanded = expand_torrent_web_seeds(&desired, &files)?;
        let baseline = self.torrent_baseline_web_seed_pairs(&old_payload, &metadata)?;
        if !self.is_aria2_control_epoch_current(id, mapping.epoch).await
            || !self.is_current_aria2_gid_mapping(&gid, &mapping)
        {
            return Err("Torrent lifecycle changed while reading web seeds".to_string());
        }
        let (expected, planned_changes) =
            plan_torrent_web_seed_change(&current, &baseline, &old_expanded, &new_expanded)?;

        if let Some(payload) = self.aria2_payloads.lock().await.get_mut(id) {
            payload.torrent_web_seeds = Some(desired.clone());
        }
        let mut changes = Vec::<(u32, Vec<String>, Vec<String>)>::new();
        for (file_index, delete, add) in planned_changes {
            changes.push((file_index, delete.clone(), add.clone()));
            if let Err(error) = self.spawner.change_torrent_uris(&gid, file_index, &delete, &add).await {
                self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                    .await;
                self.restore_torrent_web_seed_payload_if_current(
                    id,
                    &gid,
                    &mapping,
                    &old_payload,
                )
                .await;
                return Err(error);
            }
            let Some(current_uris) = current.get_mut(&file_index) else {
                self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                    .await;
                self.restore_torrent_web_seed_payload_if_current(
                    id,
                    &gid,
                    &mapping,
                    &old_payload,
                )
                .await;
                return Err("Aria2 web-seed state contains an unknown Torrent file index".to_string());
            };
            for uri in &delete {
                current_uris.remove(uri);
            }
            current_uris.extend(add.iter().cloned());
            if !self.is_aria2_control_epoch_current(id, mapping.epoch).await
                || !self.is_current_aria2_gid_mapping(&gid, &mapping)
            {
                self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                    .await;
                self.restore_torrent_web_seed_payload_if_current(
                    id,
                    &gid,
                    &mapping,
                    &old_payload,
                )
                .await;
                return Err("Torrent lifecycle changed while changing web seeds".to_string());
            }
        }
        let readback = match self.spawner.get_torrent_file_uris(&gid).await {
            Ok(readback) => match normalize_aria2_torrent_file_uris(readback, &files) {
                Ok(readback) => readback,
                Err(error) => {
                    self.rollback_torrent_web_seed_changes(id, &gid, &mapping, &changes)
                        .await;
                    self.restore_torrent_web_seed_payload_if_current(
                        id,
                        &gid,
                        &mapping,
                        &old_payload,
                    )
                    .await;
                    return Err(error);
                }
            },
            Err(error) => {
                self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                    .await;
                self.restore_torrent_web_seed_payload_if_current(
                    id,
                    &gid,
                    &mapping,
                    &old_payload,
                )
                .await;
                return Err(error);
            }
        };
        if !self.is_aria2_control_epoch_current(id, mapping.epoch).await
            || !self.is_current_aria2_gid_mapping(&gid, &mapping)
        {
            self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                .await;
            self.restore_torrent_web_seed_payload_if_current(
                id,
                &gid,
                &mapping,
                &old_payload,
            )
            .await;
            return Err("Torrent lifecycle changed while reading back web seeds".to_string());
        }
        if readback != expected {
            self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                .await;
            self.restore_torrent_web_seed_payload_if_current(
                id,
                &gid,
                &mapping,
                &old_payload,
            )
            .await;
            return Err("Aria2 web-seed readback did not match the requested state".to_string());
        }
        Ok((desired, old))
    }

    /// Attach the persisted typed seed set after addTorrent returns its GID.
    /// The addTorrent URI parameter is intentionally left unscoped; this
    /// method is the only path that supplies the required Aria2 file index.
    pub async fn install_initial_torrent_web_seeds(&self, id: &str) -> Result<(), String> {
        let _control_guard = self.acquire_aria2_control(id).await;
        let payload = self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| "Torrent retry payload is unavailable".to_string())?;
        let desired = payload.torrent_web_seeds.clone().unwrap_or_default();
        if desired.is_empty() {
            return Ok(());
        }
        let files = self.torrent_files_for_payload(id, &payload).await?;
        let (gid, mapping) = self.current_torrent_mapping(id).await?;
        let mut current = normalize_aria2_torrent_file_uris(
            self.spawner.get_torrent_file_uris(&gid).await?,
            &files,
        )?;
        if !self.is_aria2_control_epoch_current(id, mapping.epoch).await
            || !self.is_current_aria2_gid_mapping(&gid, &mapping)
        {
            return Err("Torrent lifecycle changed while reading initial web seeds".to_string());
        }
        let expanded = expand_torrent_web_seeds(&desired, &files)?;
        let expected = expected_initial_torrent_web_seed_state(&current, &expanded);
        let mut changes = Vec::<(u32, Vec<String>, Vec<String>)>::new();
        for (file_index, uri) in &expanded {
            if current
                .get(file_index)
                .is_some_and(|uris| uris.contains(uri))
            {
                continue;
            }
            if !self.is_aria2_control_epoch_current(id, mapping.epoch).await
                || !self.is_current_aria2_gid_mapping(&gid, &mapping)
            {
                self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                    .await;
                return Err("Torrent lifecycle changed while attaching web seeds".to_string());
            }
            let add = vec![uri.clone()];
            changes.push((*file_index, Vec::new(), add.clone()));
            if let Err(error) = self
                .spawner
                .change_torrent_uris(&gid, *file_index, &[], &add)
                .await
            {
                self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                    .await;
                return Err(error);
            }
            let Some(current_uris) = current.get_mut(file_index) else {
                self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                    .await;
                return Err("Aria2 web-seed state contains an unknown Torrent file index".to_string());
            };
            current_uris.insert(uri.clone());
            if !self.is_aria2_control_epoch_current(id, mapping.epoch).await
                || !self.is_current_aria2_gid_mapping(&gid, &mapping)
            {
                self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                    .await;
                return Err("Torrent lifecycle changed while attaching web seeds".to_string());
            }
        }
        let readback = match self.spawner.get_torrent_file_uris(&gid).await {
            Ok(readback) => readback,
            Err(error) => {
                self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                    .await;
                return Err(error);
            }
        };
        if !self.is_aria2_control_epoch_current(id, mapping.epoch).await
            || !self.is_current_aria2_gid_mapping(&gid, &mapping)
        {
            self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                .await;
            return Err("Torrent lifecycle changed while reading initial web seeds".to_string());
        }
        let readback = match normalize_aria2_torrent_file_uris(readback, &files) {
            Ok(readback) => readback,
            Err(error) => {
                self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                    .await;
                return Err(error);
            }
        };
        if readback != expected {
            self.rollback_torrent_web_seed_changes(&id, &gid, &mapping, &changes)
                .await;
            return Err("Aria2 did not retain the persisted Torrent web-seed set".to_string());
        }
        Ok(())
    }

    pub fn set_aria2_global_speed_limit(&self, limit: Option<String>) {
        *self
            .aria2_global_speed_limit
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = limit;
    }

    pub async fn aria2_speed_limited(&self, id: &str) -> bool {
        let item_limit = self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .and_then(|payload| payload.speed_limit.as_deref())
            .and_then(normalize_download_speed_limit);
        if item_limit.as_deref() == Some("0") {
            return false;
        }
        item_limit.is_some()
            || self
                .aria2_global_speed_limit
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .is_some()
    }

    /// Change an active aria2 transfer's speed cap without replacing its GID
    /// or queue permit. The per-download control lock and post-RPC ownership
    /// check make a late response harmless if terminal cleanup or a retry
    /// transition wins the lifecycle race.
    pub async fn set_aria2_download_speed_limit(
        &self,
        id: &str,
        limit: Option<String>,
    ) -> Result<(), String> {
        let normalized_limit = match limit.as_deref().map(str::trim) {
            None | Some("") => None,
            Some(raw) => Some(
                normalize_download_speed_limit(raw)
                    .ok_or_else(|| "invalid download speed limit".to_string())?,
            ),
        };
        let Some(_handoff_guard) = self.try_begin_aria2_handoff() else {
            return Err("Firelink is preparing to exit".to_string());
        };
        let _control_guard = self.acquire_aria2_control(id).await;

        if !self.is_registered(id).await
            || !matches!(self.active_kind(id).await, Some(TaskKind::Aria2))
        {
            return Err("download is not an active aria2 transfer".to_string());
        }
        let gid = self
            .aria2_gid_for_download(id)
            .ok_or_else(|| "active aria2 transfer has no gid".to_string())?;
        let expected_mapping = self
            .aria2_gid_mapping(&gid)
            .ok_or_else(|| "active aria2 transfer has no current gid mapping".to_string())?;
        if expected_mapping.id != id {
            return Err("aria2 gid belongs to another download".to_string());
        }
        if !self
            .is_aria2_control_epoch_current(id, expected_mapping.epoch)
            .await
        {
            return Err("active aria2 transfer has a stale control epoch".to_string());
        }

        self.spawner
            .set_download_speed_limit(&gid, normalized_limit.as_deref())
            .await?;

        let still_current = self.is_registered(id).await
            && matches!(self.active_kind(id).await, Some(TaskKind::Aria2))
            && self
                .is_aria2_control_epoch_current(id, expected_mapping.epoch)
                .await
            && self.is_current_aria2_gid_mapping(&gid, &expected_mapping)
            && self.aria2_gid_for_download(id).as_deref() == Some(gid.as_str());
        if !still_current {
            return Err("download lifecycle changed while setting speed limit".to_string());
        }

        let mut payloads = self.aria2_payloads.lock().await;
        let payload = payloads
            .get_mut(id)
            .ok_or_else(|| "active aria2 transfer payload is unavailable".to_string())?;
        payload.speed_limit = normalized_limit;
        Ok(())
    }

    /// Change an active Torrent's upload cap without replacing its GID or
    /// queue permit. The control lock and post-RPC ownership check fence a
    /// late response from a terminal or replaced lifecycle.
    pub async fn set_aria2_torrent_upload_limit(
        &self,
        id: &str,
        limit: Option<String>,
    ) -> Result<(), String> {
        let normalized_limit = match limit.as_deref().map(str::trim) {
            None | Some("") => None,
            Some(raw) => Some(
                crate::aria2_speed_limit_wire_value(raw)
                    .ok_or_else(|| "invalid torrent upload limit".to_string())?,
            ),
        };
        let Some(_handoff_guard) = self.try_begin_aria2_handoff() else {
            return Err("Firelink is preparing to exit".to_string());
        };
        let _control_guard = self.acquire_aria2_control(id).await;

        if !self.is_registered(id).await
            || !matches!(self.active_kind(id).await, Some(TaskKind::Aria2))
        {
            return Err("download is not an active aria2 transfer".to_string());
        }
        let is_torrent = self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .is_some_and(|payload| payload.is_torrent);
        if !is_torrent {
            return Err("download is not a Torrent transfer".to_string());
        }
        let gid = self
            .aria2_gid_for_download(id)
            .ok_or_else(|| "active Torrent transfer has no gid".to_string())?;
        let expected_mapping = self
            .aria2_gid_mapping(&gid)
            .ok_or_else(|| "active Torrent transfer has no current gid mapping".to_string())?;
        if expected_mapping.id != id {
            return Err("aria2 gid belongs to another download".to_string());
        }
        if !self
            .is_aria2_control_epoch_current(id, expected_mapping.epoch)
            .await
        {
            return Err("active Torrent transfer has a stale control epoch".to_string());
        }

        self.spawner
            .set_torrent_upload_limit(&gid, normalized_limit.as_deref())
            .await?;

        let still_current = self.is_registered(id).await
            && matches!(self.active_kind(id).await, Some(TaskKind::Aria2))
            && self
                .is_aria2_control_epoch_current(id, expected_mapping.epoch)
                .await
            && self.is_current_aria2_gid_mapping(&gid, &expected_mapping)
            && self.aria2_gid_for_download(id).as_deref() == Some(gid.as_str());
        if !still_current {
            return Err("Torrent lifecycle changed while setting upload limit".to_string());
        }

        let mut payloads = self.aria2_payloads.lock().await;
        let payload = payloads
            .get_mut(id)
            .ok_or_else(|| "active Torrent transfer payload is unavailable".to_string())?;
        payload.torrent_upload_limit = normalized_limit;
        Ok(())
    }

    /// Change active Torrent peer settings without replacing the GID or queue
    /// permit. Clearing a setting restores Aria2's documented default while
    /// keeping the persisted payload override-free for future retries.
    pub async fn set_aria2_torrent_peer_options(
        &self,
        id: &str,
        max_peers: Option<i64>,
        peer_speed_limit: Option<String>,
    ) -> Result<(), String> {
        let normalized_max_peers = normalize_torrent_max_peers(max_peers)?;
        let normalized_peer_speed_limit =
            normalize_torrent_peer_speed_limit(peer_speed_limit.as_deref())?;
        let rpc_max_peers = normalized_max_peers.unwrap_or(ARIA2_DEFAULT_TORRENT_MAX_PEERS);
        let rpc_peer_speed_limit = normalized_peer_speed_limit
            .as_deref()
            .unwrap_or(ARIA2_DEFAULT_TORRENT_PEER_SPEED_LIMIT);
        let Some(_handoff_guard) = self.try_begin_aria2_handoff() else {
            return Err("Firelink is preparing to exit".to_string());
        };
        let _control_guard = self.acquire_aria2_control(id).await;

        if !self.is_registered(id).await
            || !matches!(self.active_kind(id).await, Some(TaskKind::Aria2))
        {
            return Err("download is not an active aria2 transfer".to_string());
        }
        let is_torrent = self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .is_some_and(|payload| payload.is_torrent);
        if !is_torrent {
            return Err("download is not a Torrent transfer".to_string());
        }
        let gid = self
            .aria2_gid_for_download(id)
            .ok_or_else(|| "active Torrent transfer has no gid".to_string())?;
        let expected_mapping = self
            .aria2_gid_mapping(&gid)
            .ok_or_else(|| "active Torrent transfer has no current gid mapping".to_string())?;
        if expected_mapping.id != id {
            return Err("aria2 gid belongs to another download".to_string());
        }
        if !self
            .is_aria2_control_epoch_current(id, expected_mapping.epoch)
            .await
        {
            return Err("active Torrent transfer has a stale control epoch".to_string());
        }

        self.spawner
            .set_torrent_peer_options(&gid, rpc_max_peers, rpc_peer_speed_limit)
            .await?;

        let still_current = self.is_registered(id).await
            && matches!(self.active_kind(id).await, Some(TaskKind::Aria2))
            && self
                .is_aria2_control_epoch_current(id, expected_mapping.epoch)
                .await
            && self.is_current_aria2_gid_mapping(&gid, &expected_mapping)
            && self.aria2_gid_for_download(id).as_deref() == Some(gid.as_str());
        if !still_current {
            return Err("Torrent lifecycle changed while setting peer options".to_string());
        }

        let mut payloads = self.aria2_payloads.lock().await;
        let payload = payloads
            .get_mut(id)
            .ok_or_else(|| "active Torrent transfer payload is unavailable".to_string())?;
        payload.torrent_max_peers = normalized_max_peers;
        payload.torrent_peer_speed_limit = normalized_peer_speed_limit;
        Ok(())
    }

    async fn get_aria2_torrent_peer_result(
        &self,
        id: &str,
        result_kind: &str,
    ) -> Result<serde_json::Value, String> {
        let _control_guard = self.acquire_aria2_control(id).await;
        if !self.is_registered(id).await {
            return Err("Torrent peer diagnostics are unavailable for this lifecycle".to_string());
        }
        let is_torrent = self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .is_some_and(|payload| payload.is_torrent);
        if !is_torrent {
            return Err("download is not a Torrent transfer".to_string());
        }
        let gid = self
            .aria2_gid_for_download(id)
            .ok_or_else(|| "active Torrent transfer has no gid".to_string())?;
        let expected_mapping = self
            .aria2_gid_mapping(&gid)
            .ok_or_else(|| "active Torrent transfer has no current gid mapping".to_string())?;
        if expected_mapping.id != id
            || !self
                .is_aria2_control_epoch_current(id, expected_mapping.epoch)
                .await
        {
            return Err("active Torrent transfer has a stale control epoch".to_string());
        }

        let state = self.app_handle.state::<crate::AppState>();
        let result = crate::rpc_call(
            state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
            &state.aria2_secret,
            "aria2.getPeers",
            serde_json::json!([gid]),
        )
        .await
        .map_err(|error| {
            format!(
                "aria2.getPeers failed: {}",
                crate::redact_sensitive_text(&error)
            )
        })?;
        let still_current = self.is_registered(id).await
            && self
                .is_aria2_control_epoch_current(id, expected_mapping.epoch)
                .await
            && self.is_current_aria2_gid_mapping(&gid, &expected_mapping)
            && self.aria2_gid_for_download(id).as_deref() == Some(gid.as_str());
        if !still_current {
            return Err(format!("Torrent lifecycle changed while reading {result_kind}"));
        }

        Ok(result)
    }

    /// Return bounded peer diagnostics for the current Torrent GID. Endpoint
    /// and peer-id fields live only in this response; they are not persisted.
    /// The control lock and post-RPC mapping check prevent a late response from
    /// being attributed to a replaced or terminal lifecycle.
    pub async fn get_aria2_torrent_peers(
        &self,
        id: &str,
    ) -> Result<crate::ipc::TorrentPeerDiagnostics, String> {
        let result = self
            .get_aria2_torrent_peer_result(id, "peer diagnostics")
            .await?;
        parse_torrent_peer_diagnostics(result)
    }

    /// Compute bounded, anonymized swarm availability for the current
    /// Torrent lifecycle. The raw local/peer bitfields are consumed in native
    /// memory and never returned to the frontend.
    pub async fn get_aria2_torrent_availability(
        &self,
        id: &str,
    ) -> Result<crate::ipc::TorrentAvailabilitySnapshot, String> {
        let _control_guard = self.acquire_aria2_control(id).await;
        if !self.is_registered(id).await {
            return Err("Torrent availability is unavailable for this lifecycle".to_string());
        }
        if !self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .is_some_and(|payload| payload.is_torrent)
        {
            return Err("download is not a Torrent transfer".to_string());
        }
        let gid = self
            .aria2_gid_for_download(id)
            .ok_or_else(|| "active Torrent has no gid".to_string())?;
        let expected_mapping = self
            .aria2_gid_mapping(&gid)
            .ok_or_else(|| "active Torrent has no current gid mapping".to_string())?;
        if expected_mapping.id != id
            || !self
                .is_aria2_control_epoch_current(id, expected_mapping.epoch)
                .await
        {
            return Err("active Torrent has a stale control epoch".to_string());
        }
        let state = self.app_handle.state::<crate::AppState>();
        let status = crate::rpc_call(
            state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
            &state.aria2_secret,
            "aria2.tellStatus",
            serde_json::json!([gid, ["bitfield", "numPieces"]]),
        )
        .await
        .map_err(|error| {
            format!(
                "aria2.tellStatus failed: {}",
                crate::redact_sensitive_text(&error)
            )
        })?;
        if !self.is_current_aria2_gid_mapping(&gid, &expected_mapping)
            || !self
                .is_aria2_control_epoch_current(id, expected_mapping.epoch)
                .await
        {
            return Err("Torrent lifecycle changed while reading availability".to_string());
        }
        let peers = crate::rpc_call(
            state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
            &state.aria2_secret,
            "aria2.getPeers",
            serde_json::json!([gid]),
        )
        .await
        .map_err(|error| {
            format!(
                "aria2.getPeers failed: {}",
                crate::redact_sensitive_text(&error)
            )
        })?;
        let snapshot = parse_torrent_availability(status, peers)?;
        if !self.is_registered(id).await
            || !self.is_current_aria2_gid_mapping(&gid, &expected_mapping)
            || !self
                .is_aria2_control_epoch_current(id, expected_mapping.epoch)
                .await
        {
            return Err("Torrent lifecycle changed while reading availability".to_string());
        }
        Ok(snapshot)
    }

    /// Return a lifecycle-fenced, metadata-derived projection of Aria2's
    /// per-file progress. The daemon's absolute paths and URI lists are never
    /// copied across the boundary.
    pub async fn get_aria2_torrent_file_progress(
        &self,
        id: &str,
    ) -> Result<crate::ipc::TorrentFileProgressSnapshot, String> {
        let _control_guard = self.acquire_aria2_control(id).await;
        if !self.is_registered(id).await {
            return Err("live Torrent file progress is unavailable".to_string());
        }
        let payload = self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| "live Torrent file progress is unavailable".to_string())?;
        if !payload.is_torrent {
            return Err("download is not a Torrent transfer".to_string());
        }
        let torrent_path = payload
            .torrent_path
            .as_deref()
            .ok_or_else(|| "live Torrent file progress is unavailable".to_string())?;
        let torrent_path = crate::torrent::validate_managed_torrent_path(
            &self.app_handle,
            id,
            torrent_path,
        )?;
        let bytes = crate::torrent::read_bounded_torrent_bytes(&torrent_path)
            .await
            .map_err(|_| "live Torrent file progress is unavailable".to_string())?;
        let metadata = crate::torrent::parse_for_transfer(&bytes, payload.torrent_info_hash.as_deref())?;
        let gid = self
            .aria2_gid_for_download(id)
            .ok_or_else(|| "live Torrent file progress is unavailable".to_string())?;
        let expected_mapping = self
            .aria2_gid_mapping(&gid)
            .ok_or_else(|| "live Torrent file progress is unavailable".to_string())?;
        if expected_mapping.id != id
            || !self
                .is_aria2_control_epoch_current(id, expected_mapping.epoch)
                .await
        {
            return Err("live Torrent file progress is unavailable".to_string());
        }

        let state = self.app_handle.state::<crate::AppState>();
        let result = crate::rpc_call(
            state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
            &state.aria2_secret,
            "aria2.getFiles",
            serde_json::json!([gid]),
        )
        .await
        .map_err(|error| {
            format!(
                "aria2.getFiles failed: {}",
                crate::redact_sensitive_text(&error)
            )
        })?;
        let snapshot = parse_torrent_file_progress(result, &metadata.files, &metadata.padding_files)?;

        let still_current = self.is_registered(id).await
            && self
                .is_aria2_control_epoch_current(id, expected_mapping.epoch)
                .await
            && self.is_current_aria2_gid_mapping(&gid, &expected_mapping)
            && self.aria2_gid_for_download(id).as_deref() == Some(gid.as_str());
        if !still_current {
            return Err("Torrent lifecycle changed while reading file progress".to_string());
        }

        Ok(snapshot)
    }

    /// Return a bounded, lifecycle-fenced projection of Aria2's piece
    /// bitfield. The raw bitfield never crosses the native boundary; the UI
    /// receives only exact counts and balanced percentage buckets.
    pub async fn get_aria2_torrent_piece_progress(
        &self,
        id: &str,
    ) -> Result<crate::ipc::TorrentPieceProgressSnapshot, String> {
        let _control_guard = self.acquire_aria2_control(id).await;
        if !self.is_registered(id).await {
            return Err("live Torrent piece progress is unavailable".to_string());
        }
        let is_torrent = self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .is_some_and(|payload| payload.is_torrent);
        if !is_torrent {
            return Err("download is not a Torrent transfer".to_string());
        }
        let gid = self
            .aria2_gid_for_download(id)
            .ok_or_else(|| "live Torrent piece progress is unavailable".to_string())?;
        let expected_mapping = self
            .aria2_gid_mapping(&gid)
            .ok_or_else(|| "live Torrent piece progress is unavailable".to_string())?;
        if expected_mapping.id != id
            || !self
                .is_aria2_control_epoch_current(id, expected_mapping.epoch)
                .await
        {
            return Err("live Torrent piece progress is unavailable".to_string());
        }

        let state = self.app_handle.state::<crate::AppState>();
        let result = crate::rpc_call(
            state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
            &state.aria2_secret,
            "aria2.tellStatus",
            serde_json::json!([gid, ["bitfield", "pieceLength", "numPieces"]]),
        )
        .await
        .map_err(|error| {
            format!(
                "aria2.tellStatus failed: {}",
                crate::redact_sensitive_text(&error)
            )
        })?;
        let snapshot = parse_torrent_piece_progress(result)?;

        let still_current = self.is_registered(id).await
            && self
                .is_aria2_control_epoch_current(id, expected_mapping.epoch)
                .await
            && self.is_current_aria2_gid_mapping(&gid, &expected_mapping)
            && self.aria2_gid_for_download(id).as_deref() == Some(gid.as_str());
        if !still_current {
            return Err("Torrent lifecycle changed while reading piece progress".to_string());
        }

        Ok(snapshot)
    }

    /// Pop the next task, or None if empty.
    pub async fn pop_front(&self) -> Option<QueuedTask> {
        let _admission_gate = self.admission_gate.lock().await;
        let task = self.pending.lock().await.pop_front();
        if let Some(task) = &task {
            self.forget_pending_order_ordinal(&task.id, task.lifecycle_generation)
                .await;
        }
        task
    }

    /// Acquire a permit from the semaphore (blocks until one is available).
    pub async fn acquire_permit(&self) -> Option<OwnedSemaphorePermit> {
        self.semaphore.clone().acquire_owned().await.ok()
    }

    fn try_acquire_permit_after_retirement(&self) -> Option<OwnedSemaphorePermit> {
        loop {
            let permit = self.semaphore.clone().try_acquire_owned().ok()?;
            if self.retire_slot_if_needed() {
                permit.forget();
                continue;
            }
            return Some(permit);
        }
    }

    async fn acquire_permit_after_retirement(&self) -> Option<OwnedSemaphorePermit> {
        loop {
            let permit = self.acquire_permit().await?;
            if self.retire_slot_if_needed() {
                permit.forget();
                continue;
            }
            return Some(permit);
        }
    }

    /// Acquire a permit without attaching it to a download yet. Resume
    /// workers use this while they are outside the per-download control lock;
    /// the permit is parked only after the worker revalidates its epoch.
    pub async fn acquire_aria2_permit_candidate(&self) -> Option<OwnedSemaphorePermit> {
        self.acquire_permit_after_retirement().await
    }

    /// Synchronously enqueue a paused-GID Aria2 resume into `QueueManager::pending`
    /// (or claim an immediately available permit) before returning, so callers like
    /// `startQueue` and `move_many_in_queue` observe exact queue ordering immediately.
    pub async fn prepare_aria2_resume_permit(
        &self,
        id: &str,
        queue_id: &str,
        lifecycle_generation: u64,
        control_epoch: u64,
    ) -> Option<Aria2ResumePermitHandle> {
        let rx = {
            let _admission_gate = self.admission_gate.lock().await;
            if self.aria2_shutdown_requested()
                || !self
                    .is_registered_generation_or_legacy(id, lifecycle_generation)
                    .await
                || self.is_aria2_retry_cancelled(id).await
                || !self.is_aria2_control_epoch_current(id, control_epoch).await
            {
                return None;
            }
            let queue_has_earlier_pending = self
                .pending
                .lock()
                .await
                .iter()
                .any(|task| task.queue_id == queue_id && task.id != id);
            if !queue_has_earlier_pending
                && !self.aria2_dispatch_held()
                && !self.system_action_pending.load(Ordering::Acquire)
                && !self.active_queue_dispatch_holds().await.contains(queue_id)
            {
                let global_target = self.target_capacity.load(Ordering::Relaxed);
                let queue_limit = self
                    .queue_limits
                    .lock()
                    .await
                    .get(queue_id)
                    .copied()
                    .unwrap_or(global_target)
                    .min(global_target);
                let ownership = self.queue_permit_ownership.lock().await;
                let active_in_queue = ownership
                    .values()
                    .filter(|active| active.queue_id == queue_id)
                    .count();
                let already_owned = ownership.contains_key(id);
                drop(ownership);
                if !already_owned && active_in_queue < queue_limit {
                    if let Some(permit) = self.try_acquire_permit_after_retirement() {
                        // Prune any superseded queued Aria2Resume for this id.
                        self.pending.lock().await.retain(|existing| {
                            !(existing.id == id
                                && matches!(existing.kind, TaskKind::Aria2Resume { .. }))
                        });
                        self.aria2_pending_resume_waiters
                            .lock()
                            .unwrap_or_else(|error| error.into_inner())
                            .retain(|(download_id, _), _| download_id != id);
                        self.queue_permit_ownership.lock().await.insert(
                            id.to_string(),
                            QueuePermitOwnership {
                                queue_id: queue_id.to_string(),
                                lifecycle_generation,
                                active: false,
                            },
                        );
                        return Some(Aria2ResumePermitHandle::Immediate(permit));
                    }
                }
            }
            if self.aria2_shutdown_requested()
                || !self.is_aria2_control_epoch_current(id, control_epoch).await
            {
                return None;
            }
            let (tx, rx) = tokio::sync::oneshot::channel();
            let task = QueuedTask {
                id: id.to_string(),
                queue_id: queue_id.to_string(),
                kind: TaskKind::Aria2Resume { control_epoch },
                payload: SpawnPayload::default(),
                lifecycle_generation,
            };
            self.ensure_pending_order_ordinal(&task).await;
            {
                let mut pending = self.pending.lock().await;
                pending.retain(|existing| {
                    !(existing.id == id && matches!(existing.kind, TaskKind::Aria2Resume { .. }))
                });
                pending.push_back(task);
            }
            let inserted = {
                let accepting = self
                    .aria2_handoff_accepting
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                let daemon_shutting_down = self
                    .app_handle
                    .try_state::<crate::Aria2DaemonGuard>()
                    .is_some_and(|guard| guard.is_shutting_down());
                if !*accepting || daemon_shutting_down {
                    false
                } else {
                    let mut waiters = self
                        .aria2_pending_resume_waiters
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    waiters.retain(|(download_id, _), _| download_id != id);
                    waiters.insert((id.to_string(), control_epoch), tx);
                    true
                }
            };
            if !inserted {
                let mut pending = self.pending.lock().await;
                pending.retain(|existing| {
                    !(existing.id == id
                        && matches!(existing.kind, TaskKind::Aria2Resume { control_epoch: epoch } if epoch == control_epoch))
                });
                return None;
            }
            rx
        };
        self.notify.notify_waiters();
        Some(Aria2ResumePermitHandle::Queued(rx))
    }

    pub async fn wait_for_prepared_aria2_resume_permit(
        &self,
        id: &str,
        control_epoch: u64,
        handle: Aria2ResumePermitHandle,
    ) -> Option<OwnedSemaphorePermit> {
        match handle {
            Aria2ResumePermitHandle::Immediate(permit) => Some(permit),
            Aria2ResumePermitHandle::Queued(rx) => {
                let permit = rx.await.ok();
                if permit.is_none() {
                    let mut pending = self.pending.lock().await;
                    pending.retain(|task| {
                        !(task.id == id
                            && matches!(task.kind, TaskKind::Aria2Resume { control_epoch: epoch } if epoch == control_epoch))
                    });
                }
                permit
            }
        }
    }

    /// Route a paused-GID Aria2 resume through `QueueManager::pending` when no
    /// slot is immediately free so `pendingOrder`, manual reordering, and
    /// dispatcher admission treat resumed GIDs identically to queued tasks.
    pub async fn enqueue_and_wait_for_aria2_resume_permit(
        &self,
        id: &str,
        queue_id: &str,
        lifecycle_generation: u64,
        control_epoch: u64,
    ) -> Option<OwnedSemaphorePermit> {
        let handle = self
            .prepare_aria2_resume_permit(id, queue_id, lifecycle_generation, control_epoch)
            .await?;
        self.wait_for_prepared_aria2_resume_permit(id, control_epoch, handle)
            .await
    }

    /// Acquire and reserve both the global slot and a queue slot for a resume
    /// that may still be outside the per-download control lock. The reservation
    /// is generation-stamped so a concurrent pause cannot be overwritten by a
    /// late resume worker.
    pub async fn acquire_aria2_permit_candidate_for_queue(
        &self,
        id: &str,
        queue_id: &str,
        lifecycle_generation: u64,
        control_epoch: u64,
    ) -> Option<OwnedSemaphorePermit> {
        loop {
            if self.aria2_shutdown_requested()
                || !self
                .is_registered_generation_or_legacy(id, lifecycle_generation)
                .await
                || self.is_aria2_retry_cancelled(id).await
                || !self.is_aria2_control_epoch_current(id, control_epoch).await
            {
                return None;
            }
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(permit) = self
                .try_reserve_queue_slot(id, queue_id, lifecycle_generation)
                .await
            {
                if !self.aria2_shutdown_requested()
                    && self
                    .is_registered_generation_or_legacy(id, lifecycle_generation)
                    .await
                    && !self.is_aria2_retry_cancelled(id).await
                    && self
                        .is_aria2_control_epoch_current(id, control_epoch)
                        .await
                {
                    return Some(permit);
                }
                self.release_queue_reservation_for_generation(id, lifecycle_generation)
                    .await;
                drop(permit);
                return None;
            }
            if let Some(delay) = self.next_queue_dispatch_hold_delay().await {
                tokio::select! {
                    _ = notified => {}
                    _ = tokio::time::sleep(delay) => {}
                }
            } else {
                notified.await;
            }
        }
    }

    fn retire_slot_if_needed(&self) -> bool {
        let mut debt = self.slots_to_retire.load(Ordering::Relaxed);
        while debt > 0 {
            match self.slots_to_retire.compare_exchange_weak(
                debt,
                debt - 1,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => return true,
                Err(actual) => debt = actual,
            }
        }
        false
    }

    async fn try_reserve_queue_slot(
        &self,
        id: &str,
        queue_id: &str,
        lifecycle_generation: u64,
    ) -> Option<OwnedSemaphorePermit> {
        let _admission_gate = self.admission_gate.lock().await;
        if self.aria2_shutdown_requested()
            || self.system_action_pending.load(Ordering::Acquire)
        {
            return None;
        }
        if self.active_queue_dispatch_holds().await.contains(queue_id) {
            return None;
        }
        let mut ownership = self.queue_permit_ownership.lock().await;
        if ownership.contains_key(id)
            || self.active_permits.lock().await.contains_key(id)
        {
            return None;
        }

        let global_target = self.target_capacity.load(Ordering::Relaxed);
        let queue_limit = self
            .queue_limits
            .lock()
            .await
            .get(queue_id)
            .copied()
            .unwrap_or(global_target)
            .min(global_target);
        let queue_active = ownership
            .values()
            .filter(|active| active.queue_id == queue_id)
            .count();
        if queue_active >= queue_limit {
            return None;
        }

        let permit = self.try_acquire_permit_after_retirement()?;
        ownership.insert(
            id.to_string(),
            QueuePermitOwnership {
                queue_id: queue_id.to_string(),
                lifecycle_generation,
                active: false,
            },
        );
        Some(permit)
    }

    async fn release_queue_reservation_for_generation(&self, id: &str, generation: u64) {
        let _admission_gate = self.admission_gate.lock().await;
        let removed = self
            .queue_permit_ownership
            .lock()
            .await
            .get(id)
            .is_some_and(|ownership| {
                ownership.lifecycle_generation == generation && !ownership.active
            });
        if removed {
            self.queue_permit_ownership.lock().await.remove(id);
            self.notify.notify_waiters();
        }
    }

    /// Return a dispatched task to its original pending position while
    /// releasing the queue reservation and global permit. A stale lifecycle
    /// still relinquishes its ownership, but is never reinserted into pending.
    async fn restore_dispatch_task_to_pending(
        &self,
        index: usize,
        selected_ordinal: u64,
        task: QueuedTask,
        previous_cursor: Option<String>,
        unparked_permit: Option<OwnedSemaphorePermit>,
    ) -> bool {
        let id = task.id.clone();
        let generation = task.lifecycle_generation;
        let _admission_gate = self.admission_gate.lock().await;
        let removal_requested = self.removal_requested(&id);

        let owned = {
            let ownership = self.queue_permit_ownership.lock().await;
            ownership
                .get(&id)
                .filter(|owned| owned.lifecycle_generation == generation)
                .cloned()
        };
        let Some(owned) = owned else {
            self.pending_order_ordinals
                .lock()
                .await
                .remove(&(id.clone(), generation));
            drop(unparked_permit);
            drop(_admission_gate);
            return false;
        };

        let registered_generation = self
            .registered_lifecycle_generations
            .lock()
            .await
            .get(&id)
            .copied();
        let registered = registered_generation == Some(generation)
            || (generation == 0
                && registered_generation.is_none()
                && self.registered_ids.lock().await.contains(&id));
        let cancelled = self
            .enqueue_cancellations
            .lock()
            .await
            .get(&id)
            .is_some_and(|cancelled| *cancelled >= generation);
        let should_restore = registered && !cancelled && !removal_requested;

        let order_key = (id.clone(), generation);
        let mut pending_ordinals = self.pending_order_ordinals.lock().await;
        if should_restore {
            let ordinal = pending_ordinals
                .get(&order_key)
                .filter(|entry| entry.queue_id == owned.queue_id)
                .map_or(selected_ordinal, |entry| entry.ordinal);
            pending_ordinals.insert(
                order_key,
                PendingOrderEntry {
                    queue_id: owned.queue_id.clone(),
                    ordinal,
                },
            );
            let mut pending = self.pending.lock().await;
            let insert_at = Self::stable_pending_insert_index(
                &pending,
                &task,
                ordinal,
                index,
                &pending_ordinals,
            );
            pending.insert(insert_at, task);
            let mut cursor = self.dispatch_cursor.lock().await;
            if cursor.as_deref() == Some(owned.queue_id.as_str()) {
                *cursor = previous_cursor;
            }
        } else {
            pending_ordinals.remove(&order_key);
        }
        drop(pending_ordinals);

        // Clear queue ownership and synchronously drop any unparked permit
        // under `queue_permit_ownership` before removing and synchronously
        // dropping any parked permit under `active_permits`. That guarantees
        // observers seeing cleared ownership or `!has_active_permit(id)` also
        // see the restored pending task and returned semaphore slot.
        {
            let mut ownership = self.queue_permit_ownership.lock().await;
            ownership.remove(&id);
            drop(unparked_permit);
        }

        let active_generation = self
            .active_permit_generations
            .lock()
            .await
            .get(&id)
            .copied();
        let remove_active_permit = active_generation == Some(generation)
            || (owned.active && active_generation.is_none());
        if remove_active_permit {
            if active_generation == Some(generation) {
                self.active_permit_generations.lock().await.remove(&id);
            }
            self.active_kinds.lock().await.remove(&id);
            let mut permits = self.active_permits.lock().await;
            drop(permits.remove(&id));
        }

        drop(_admission_gate);
        self.notify.notify_waiters();
        if remove_active_permit {
            self.sync_power_activity().await;
        }
        should_restore
    }

    async fn activate_admitted_permit(
        &self,
        id: &str,
        lifecycle_generation: u64,
        permit: OwnedSemaphorePermit,
    ) -> Result<(), Option<OwnedSemaphorePermit>> {
        let _admission_gate = self.admission_gate.lock().await;
        if self.system_action_pending.load(Ordering::Acquire) {
            return Err(Some(permit));
        }
        let mut ownership = self.queue_permit_ownership.lock().await;
        let owned = ownership
            .get(id)
            .is_some_and(|entry| entry.lifecycle_generation == lifecycle_generation && !entry.active);
        let active_already_owned = self.active_permits.lock().await.contains_key(id);
        if !owned || active_already_owned {
            if owned {
                ownership.remove(id);
                self.notify.notify_waiters();
            }
            return Err(None);
        }
        if let Some(entry) = ownership.get_mut(id) {
            entry.active = true;
        }
        drop(ownership);
        self.active_permits.lock().await.insert(id.to_string(), permit);
        self.active_permit_generations
            .lock()
            .await
            .insert(id.to_string(), lifecycle_generation);
        self.sync_power_activity().await;
        Ok(())
    }

    async fn try_admit_next_task(
        &self,
    ) -> Option<(
        OwnedSemaphorePermit,
        QueuedTask,
        usize,
        Option<String>,
        u64,
        Aria2HandoffGuard,
    )> {
        let _admission_gate = self.admission_gate.lock().await;
        if self.app_handle.try_state::<crate::Aria2DaemonGuard>()
            .is_some_and(|guard| guard.is_shutting_down())
        {
            return None;
        }
        if self.system_action_pending.load(Ordering::Acquire) {
            return None;
        }
        let mut pending = self.pending.lock().await;
        if pending.is_empty() {
            return None;
        }

        let held_queues = self.active_queue_dispatch_holds().await;
        let ownership = self.queue_permit_ownership.lock().await;
        let mut queue_ids = Vec::new();
        let mut seen = HashSet::new();
        let aria2_dispatch_held = self.aria2_dispatch_held();
        for task in pending.iter() {
            if (!aria2_dispatch_held
                || !matches!(&task.kind, TaskKind::Aria2 | TaskKind::Aria2Resume { .. }))
                && !ownership.contains_key(&task.id)
                && !held_queues.contains(&task.queue_id)
                && seen.insert(task.queue_id.clone())
            {
                queue_ids.push(task.queue_id.clone());
            }
        }
        if queue_ids.is_empty() {
            return None;
        }

        let cursor = self.dispatch_cursor.lock().await.clone();
        let start = cursor
            .as_ref()
            .and_then(|queue_id| queue_ids.iter().position(|candidate| candidate == queue_id))
            .map_or(0, |position| (position + 1) % queue_ids.len());
        let global_target = self.target_capacity.load(Ordering::Relaxed);
        let queue_limits = self.queue_limits.lock().await;
        let selected_queue = (0..queue_ids.len()).find_map(|offset| {
            let queue_id = &queue_ids[(start + offset) % queue_ids.len()];
            let queue_limit = queue_limits
                .get(queue_id)
                .copied()
                .unwrap_or(global_target)
                .min(global_target);
            let active = ownership
                .values()
                .filter(|active| active.queue_id == *queue_id)
                .count();
            (active < queue_limit).then_some(queue_id.clone())
        })?;
        let task_index = pending
            .iter()
            .position(|task| {
                task.queue_id == selected_queue
                    && (!aria2_dispatch_held
                        || !matches!(&task.kind, TaskKind::Aria2 | TaskKind::Aria2Resume { .. }))
                    && !ownership.contains_key(&task.id)
            })?;
        drop(queue_limits);
        drop(ownership);

        let Some(handoff_guard) = self.try_begin_aria2_handoff() else {
            return None;
        };
        let permit = self.try_acquire_permit_after_retirement()?;
        let previous_cursor = cursor;
        let task = pending.remove(task_index)?;
        self.queue_permit_ownership.lock().await.insert(
            task.id.clone(),
            QueuePermitOwnership {
                queue_id: selected_queue.clone(),
                lifecycle_generation: task.lifecycle_generation,
                active: false,
            },
        );
        *self.dispatch_cursor.lock().await = Some(selected_queue);
        let pending_ordinal = self.ensure_pending_order_ordinal(&task).await;
        Some((
            permit,
            task,
            task_index,
            previous_cursor,
            pending_ordinal,
            handoff_guard,
        ))
    }

    /// Park an already-acquired permit under `id`.
    pub async fn park_permit(&self, id: &str, permit: OwnedSemaphorePermit) {
        self.park_permit_for_queue(id, "main", 0, permit).await;
    }

    async fn park_permit_for_queue(
        &self,
        id: &str,
        queue_id: &str,
        lifecycle_generation: u64,
        permit: OwnedSemaphorePermit,
    ) {
        let _admission_gate = self.admission_gate.lock().await;
        if self.system_action_pending.load(Ordering::Acquire) {
            return;
        }
        self.active_permits
            .lock()
            .await
            .insert(id.to_string(), permit);
        self.queue_permit_ownership.lock().await.insert(
            id.to_string(),
            QueuePermitOwnership {
                queue_id: queue_id.to_string(),
                lifecycle_generation,
                active: true,
            },
        );
        self.sync_power_activity().await;
    }

    /// Park a candidate only when no newer lifecycle has already claimed the
    /// download. Dropping a duplicate candidate returns its slot safely.
    pub async fn park_aria2_permit_if_missing(
        &self,
        id: &str,
        permit: OwnedSemaphorePermit,
    ) -> bool {
        self.park_aria2_permit_if_missing_for_queue(id, "main", 0, permit)
            .await
    }

    /// Activate a queue-aware resume reservation. The caller owns the permit
    /// while it revalidates the lifecycle under the per-download control lock.
    pub async fn park_aria2_permit_if_missing_for_queue(
        &self,
        id: &str,
        queue_id: &str,
        lifecycle_generation: u64,
        permit: OwnedSemaphorePermit,
    ) -> bool {
        self.park_aria2_permit_for_resume(id, queue_id, lifecycle_generation, permit)
            .await
            == ParkAria2PermitOutcome::Parked
    }

    pub async fn park_aria2_permit_for_resume(
        &self,
        id: &str,
        queue_id: &str,
        lifecycle_generation: u64,
        permit: OwnedSemaphorePermit,
    ) -> ParkAria2PermitOutcome {
        let _admission_gate = self.admission_gate.lock().await;
        if self.aria2_shutdown_requested() {
            let remove_reservation = self
                .queue_permit_ownership
                .lock()
                .await
                .get(id)
                .is_some_and(|entry| {
                    entry.queue_id == queue_id
                        && entry.lifecycle_generation == lifecycle_generation
                        && !entry.active
                });
            if remove_reservation {
                self.queue_permit_ownership.lock().await.remove(id);
                self.notify.notify_waiters();
            }
            return ParkAria2PermitOutcome::Stale;
        }
        let registered_generation = self
            .registered_lifecycle_generations
            .lock()
            .await
            .get(id)
            .copied();
        let mut ownership = self.queue_permit_ownership.lock().await;
        if self.system_action_pending.load(Ordering::Acquire) {
            let remove_reservation = ownership.get(id).is_some_and(|entry| {
                entry.queue_id == queue_id
                    && entry.lifecycle_generation == lifecycle_generation
                    && !entry.active
            });
            if remove_reservation {
                ownership.remove(id);
                self.notify.notify_waiters();
            }
            return ParkAria2PermitOutcome::DeferredBySystemAction;
        }
        let has_matching_reservation = ownership.get(id).is_some_and(|entry| {
            entry.queue_id == queue_id
                && entry.lifecycle_generation == lifecycle_generation
                && !entry.active
                && (registered_generation == Some(lifecycle_generation)
                    || (registered_generation.is_none() && lifecycle_generation == 0))
        });
        if ownership.contains_key(id) && !has_matching_reservation {
            let remove_reservation = ownership
                .get(id)
                .is_some_and(|entry| entry.lifecycle_generation == lifecycle_generation && !entry.active);
            if remove_reservation {
                ownership.remove(id);
                self.notify.notify_waiters();
            }
            return ParkAria2PermitOutcome::Stale;
        }
        if ownership.get(id).is_none()
            && registered_generation.is_some_and(|current| current != lifecycle_generation)
        {
            return ParkAria2PermitOutcome::Stale;
        }
        let mut permits = self.active_permits.lock().await;
        if permits.contains_key(id) {
            return ParkAria2PermitOutcome::Stale;
        }
        permits.insert(id.to_string(), permit);
        drop(permits);
        if let Some(entry) = ownership.get_mut(id) {
            entry.active = true;
        } else {
            ownership.insert(
                id.to_string(),
                QueuePermitOwnership {
                    queue_id: queue_id.to_string(),
                    lifecycle_generation,
                    active: true,
                },
            );
        }
        drop(ownership);
        self.active_permit_generations
            .lock()
            .await
            .insert(id.to_string(), lifecycle_generation);
        self.active_kinds
            .lock()
            .await
            .insert(id.to_string(), TaskKind::Aria2);
        self.sync_power_activity().await;
        ParkAria2PermitOutcome::Parked
    }

    pub async fn release_aria2_permit_candidate(&self, id: &str, lifecycle_generation: u64) {
        self.release_queue_reservation_for_generation(id, lifecycle_generation)
            .await;
    }

    pub async fn active_kind(&self, id: &str) -> Option<TaskKind> {
        self.active_kinds.lock().await.get(id).cloned()
    }

    /// Ensure an aria2 transfer owns exactly one queue permit. Returns true
    /// when this call acquired and parked the permit, false when one was
    /// already parked.
    pub async fn ensure_aria2_permit(&self, id: &str) -> bool {
        self.ensure_aria2_permit_for_queue(id, "main").await
    }

    /// Ensure a paused or externally recovered aria2 transfer owns one global
    /// permit and one slot in its queue. This waits without holding a
    /// per-download control lock and wakes on either kind of capacity change.
    pub async fn ensure_aria2_permit_for_queue(&self, id: &str, queue_id: &str) -> bool {
        loop {
            if self.has_active_permit(id).await
                || self.queue_permit_ownership.lock().await.contains_key(id)
            {
                return false;
            }
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let generation = self
                .registered_lifecycle_generation(id)
                .await
                .unwrap_or_default();
            if let Some(permit) = self
                .try_reserve_queue_slot(id, queue_id, generation)
                .await
            {
                if self.park_aria2_permit_if_missing_for_queue(
                    id,
                    queue_id,
                    generation,
                    permit,
                )
                .await
                {
                    self.active_kinds
                        .lock()
                        .await
                        .insert(id.to_string(), TaskKind::Aria2);
                    return true;
                }
                return false;
            }
            if let Some(delay) = self.next_queue_dispatch_hold_delay().await {
                tokio::select! {
                    _ = notified => {}
                    _ = tokio::time::sleep(delay) => {}
                }
            } else {
                notified.await;
            }
        }
    }

    pub async fn release_permit(&self, id: &str) {
        let _admission_gate = self.admission_gate.lock().await;
        let queue_removed = self.queue_permit_ownership.lock().await.remove(id).is_some();
        let removed = self.active_permits.lock().await.remove(id).is_some();
        self.active_permit_generations.lock().await.remove(id);
        self.active_kinds.lock().await.remove(id);
        if removed || queue_removed {
            self.notify.notify_waiters();
        }
        drop(_admission_gate);
        self.sync_power_activity().await;
    }

    pub(crate) async fn release_permit_for_generation(&self, id: &str, generation: u64) {
        let _admission_gate = self.admission_gate.lock().await;
        let removed = {
            let mut permits = self.active_permits.lock().await;
            let mut generations = self.active_permit_generations.lock().await;
            let queue_owned = self
                .queue_permit_ownership
                .lock()
                .await
                .get(id)
                .is_some_and(|ownership| ownership.lifecycle_generation == generation);
            if queue_owned || generations.get(id).copied() == Some(generation) {
                generations.remove(id);
                let active_removed = permits.remove(id).is_some();
                if queue_owned {
                    self.queue_permit_ownership.lock().await.remove(id);
                }
                active_removed || queue_owned
            } else {
                false
            }
        };
        if removed {
            self.active_kinds.lock().await.remove(id);
            self.notify.notify_waiters();
            drop(_admission_gate);
            self.sync_power_activity().await;
        }
    }

    pub async fn has_active_permit(&self, id: &str) -> bool {
        self.active_permits.lock().await.contains_key(id)
    }

    /// Atomically fence new transfer admission after checking all backend-owned
    /// work. The frontend performs the same check for a useful user message,
    /// but this backend transition closes the check-to-action race.
    pub async fn begin_system_action(&self, force: bool) -> Result<(), String> {
        let _admission_gate = self.admission_gate.lock().await;
        if self.system_action_pending.load(Ordering::Acquire) {
            return Err("Another system action is already pending".to_string());
        }
        if !force
            && (!self.pending.lock().await.is_empty()
                || !self.queue_permit_ownership.lock().await.is_empty()
                || !self.active_permits.lock().await.is_empty()
                || !self.aria2_dispatch_inflight.lock().await.is_empty()
                || self.has_active_or_waiting_seeds()
                || self.has_torrent_moves())
        {
            return Err("System action was skipped because downloads are still active or queued".to_string());
        }
        self.system_action_pending.store(true, Ordering::Release);
        Ok(())
    }

    pub fn end_system_action(&self) {
        self.system_action_pending.store(false, Ordering::Release);
        self.notify.notify_waiters();
    }

    /// Retire a GID the replacement daemon confirmed absent. Keep the
    /// durable download and files so the user can resume it.
    pub(crate) async fn pause_missing_aria2_gid(&self, gid: &str, mapping: &Aria2GidMapping) {
        let id = &mapping.id;
        let _control_guard = self.acquire_aria2_control(id).await;
        if self.aria2_shutdown_requested()
            || self.removal_requested(id)
            || !self.is_current_aria2_gid_mapping(gid, mapping)
            || self.aria2_gid_for_download(id).as_deref() != Some(gid)
        {
            return;
        }
        let generation = self.registered_lifecycle_generation(id).await.unwrap_or_default();
        let epoch = self.next_aria2_control_epoch(id).await;
        self.cancel_aria2_retries(id).await;
        self.clear_aria2_retry_state(id).await;
        self.clear_aria2_allocation(id).await;
        self.forget_aria2_gid(id).await;
        self.release_registered_id(id).await;
        self.release_permit(id).await;
        use tauri::Emitter;
        let event = DownloadStateEvent::new(id, DownloadStatus::Paused)
            .with_aria2_owner(gid, generation, epoch, mapping.owner_revision);
        let _ = self.app_handle.emit("download-state", event);
    }

    /// Number of un-acquired permits currently in the semaphore pool.
    pub fn available_permits(&self) -> usize {
        self.semaphore.available_permits()
    }

    /// Hold only queued Aria2 work while its daemon is offline or recovering.
    /// The dispatcher is woken for both transitions so Media work can keep
    /// flowing during a hold and Aria2 work resumes promptly after it clears.
    pub fn set_aria2_dispatch_hold(&self, held: bool) {
        {
            let mut state = self
                .aria2_dispatch_hold
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if held && state.permanent_startup_failure {
                state.daemon_recovery_held = false;
            } else {
                state.daemon_recovery_held = held;
            }
        }
        self.notify.notify_waiters();
    }

    /// Hold queued Aria2 work while rejected-shutdown media recovery completes,
    /// orthogonal to Aria2 daemon crash/restart recovery holds.
    pub fn set_aria2_media_shutdown_hold(&self, held: bool) {
        {
            let mut state = self
                .aria2_dispatch_hold
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.media_shutdown_held = held;
        }
        self.notify.notify_waiters();
    }

    /// Mark that initial Aria2 startup failed permanently (no supervisor loop
    /// will recover it). Clears any daemon recovery hold and wakes queued work
    /// so pending Aria2 tasks fail immediately with the startup error instead
    /// of remaining silently wedged in `Queued`.
    pub fn mark_aria2_startup_permanently_failed(&self) {
        {
            let mut state = self
                .aria2_dispatch_hold
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.permanent_startup_failure = true;
            state.daemon_recovery_held = false;
            state.recovery_epoch = state.recovery_epoch.saturating_add(1);
        }
        self.notify.notify_waiters();
    }

    /// Record that Aria2 is live and WebSocket reconciliation completed.
    /// Advances the recovery epoch so any older in-flight `add_uri` timeout
    /// cannot re-arm a stale hold against the healthy daemon, and releases an
    /// active daemon recovery hold. Returns `true` if a hold was cleared.
    pub fn complete_aria2_daemon_recovery(&self) -> bool {
        let was_held = {
            let mut state = self
                .aria2_dispatch_hold
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            state.permanent_startup_failure = false;
            state.recovery_epoch = state.recovery_epoch.saturating_add(1);
            std::mem::replace(&mut state.daemon_recovery_held, false)
        };
        if was_held {
            self.notify.notify_waiters();
        }
        was_held
    }

    fn aria2_recovery_epoch(&self) -> u64 {
        self.aria2_dispatch_hold
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .recovery_epoch
    }

    fn try_hold_aria2_dispatch_for_recovery(
        &self,
        epoch_before: u64,
    ) -> Aria2RecoveryHoldOutcome {
        let outcome = {
            let mut state = self
                .aria2_dispatch_hold
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if state.permanent_startup_failure {
                state.daemon_recovery_held = false;
                Aria2RecoveryHoldOutcome::PermanentStartupFailure
            } else if state.recovery_epoch != epoch_before {
                Aria2RecoveryHoldOutcome::DaemonAlreadyRecovered
            } else {
                state.daemon_recovery_held = true;
                Aria2RecoveryHoldOutcome::Held
            }
        };
        self.notify.notify_waiters();
        outcome
    }

    /// Whether the Aria2 queue is currently held for daemon recovery specifically.
    pub fn aria2_daemon_recovery_held(&self) -> bool {
        self.aria2_dispatch_hold
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .daemon_recovery_held
    }

    /// Whether the Aria2 queue is currently held for daemon recovery or media
    /// shutdown recovery.
    pub fn aria2_dispatch_held(&self) -> bool {
        let state = self
            .aria2_dispatch_hold
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.daemon_recovery_held || state.media_shutdown_held
    }

    pub(crate) fn emit_state_for_lifecycle(
        &self,
        id: impl Into<String>,
        status: DownloadStatus,
        lifecycle_generation: u64,
    ) {
        use tauri::Emitter;
        let event = DownloadStateEvent::new(id, status)
            .with_lifecycle_generation(lifecycle_generation);
        let _ = self.app_handle.emit("download-state", event);
    }

    pub(crate) async fn emit_aria2_state_with_owner(
        &self,
        id: &str,
        status: DownloadStatus,
        gid: &str,
        control_epoch: u64,
        lifecycle_generation: u64,
        owner_revision: u64,
    ) {
        let mapping = Aria2GidMapping {
            id: id.to_string(),
            epoch: control_epoch,
            owner_revision,
        };
        if !self
            .is_registered_generation_or_legacy(id, lifecycle_generation)
            .await
            || !self.is_aria2_control_epoch_current(id, control_epoch).await
            || !self.is_current_aria2_gid_mapping(gid, &mapping)
        {
            return;
        }

        use tauri::Emitter;
        let event = DownloadStateEvent::new(id, status).with_aria2_owner(
            gid,
            lifecycle_generation,
            control_epoch,
            owner_revision,
        );
        let _ = self.app_handle.emit("download-state", event);
    }

    pub(crate) async fn emit_current_aria2_state(
        &self,
        id: &str,
        status: DownloadStatus,
    ) {
        let Some(gid) = self.aria2_gid_for_download(id) else {
            return;
        };
        let Some(mapping) = self.aria2_gid_mapping(&gid) else {
            return;
        };
        let lifecycle_generation = self
            .registered_lifecycle_generation(id)
            .await
            .unwrap_or_default();
        self.emit_aria2_state_with_owner(
            id,
            status,
            &gid,
            mapping.epoch,
            lifecycle_generation,
            mapping.owner_revision,
        )
        .await;
    }

    fn emit_allocation_event(&self, id: &str, pending: bool, lifecycle_generation: u64) {
        use tauri::Emitter;
        let _ = self.app_handle.emit(
            "download-allocation",
            DownloadAllocationEvent {
                id: id.to_string(),
                pending,
                lifecycle_generation: lifecycle_generation.to_string(),
            },
        );
    }

    pub fn aria2_allocation_phase_eligible(payload: &SpawnPayload) -> bool {
        if payload.is_media || payload.is_torrent || payload.torrent_verify_only {
            return false;
        }
        true
    }

    fn aria2_allocation_telemetry_available(&self) -> bool {
        self.app_handle
            .try_state::<crate::Aria2DaemonGuard>()
            .is_some_and(|guard| guard.allocation_telemetry_available())
    }

    async fn begin_aria2_allocation(
        &self,
        id: &str,
        control_epoch: u64,
        lifecycle_generation: u64,
        payload: &SpawnPayload,
    ) {
        // Allocation-aware daemons report the actual file-allocation job.
        // Keep the preallocation hint only for older engines.
        if self.aria2_allocation_telemetry_available() || !Self::aria2_allocation_phase_eligible(payload) {
            return;
        }
        self.aria2_allocation_pending
            .lock()
            .await
            .insert(id.to_string(), (control_epoch, lifecycle_generation));
        self.emit_allocation_event(id, true, lifecycle_generation);
    }

    pub async fn clear_aria2_allocation_for_lifecycle_generation(
        &self,
        id: &str,
        lifecycle_generation: u64,
    ) {
        let cleared_generation = {
            let mut pending = self.aria2_allocation_pending.lock().await;
            let Some((_, pending_generation)) = pending.get(id).copied() else {
                return;
            };
            if pending_generation != lifecycle_generation {
                return;
            }
            pending.remove(id).map(|(_, generation)| generation)
        };
        if let Some(cleared_generation) = cleared_generation {
            self.aria2_allocation_ws_started_at.lock().await.remove(id);
            self.aria2_allocation_ws_completed_at.lock().await.remove(id);
            self.emit_allocation_event(id, false, cleared_generation);
        }
    }

    pub async fn clear_aria2_allocation_for_epoch(&self, id: &str, control_epoch: u64) {
        let lifecycle_generation = {
            let mut pending = self.aria2_allocation_pending.lock().await;
            let Some((pending_epoch, lifecycle_generation)) = pending.get(id).copied() else {
                return;
            };
            if pending_epoch != control_epoch {
                return;
            }
            pending.remove(id);
            lifecycle_generation
        };
        self.aria2_allocation_ws_started_at.lock().await.remove(id);
        self.aria2_allocation_ws_completed_at.lock().await.remove(id);
        self.emit_allocation_event(id, false, lifecycle_generation);
    }

    pub async fn clear_aria2_allocation(&self, id: &str) {
        let lifecycle_generation = self
            .aria2_allocation_pending
            .lock()
            .await
            .remove(id)
            .map(|(_, lifecycle_generation)| lifecycle_generation);
        self.aria2_allocation_ws_started_at.lock().await.remove(id);
        self.aria2_allocation_ws_completed_at.lock().await.remove(id);
        if let Some(lifecycle_generation) = lifecycle_generation {
            self.emit_allocation_event(id, false, lifecycle_generation);
        }
    }

    /// Apply explicit engine telemetry only to the observed native lifecycle.
    pub async fn observe_aria2_allocation(&self, gid: &str, mapping: &Aria2GidMapping, pending: bool) {
        self.observe_aria2_allocation_inner(gid, mapping, pending, None, false).await;
    }

    /// Apply polled `tellActive` allocation telemetry, ignoring stale values
    /// from polls initiated before a newer WebSocket allocation transition.
    pub async fn observe_aria2_allocation_from_poll(
        &self,
        gid: &str,
        mapping: &Aria2GidMapping,
        pending: bool,
        poll_started_at: Instant,
    ) {
        self.observe_aria2_allocation_inner(gid, mapping, pending, Some(poll_started_at), false).await;
    }

    /// Apply real-time WebSocket `aria2.onFileAllocationStart`/`Complete` telemetry.
    /// Buffers early events arriving before `remember_gid` or magnet child adoption.
    pub async fn observe_aria2_allocation_ws(&self, gid: &str, pending: bool) {
        let mapping = {
            let _gid_state = self.aria2_gid_state.lock().await;
            match self.aria2_gid_mapping(gid) {
                Some(mapping) => Some(mapping),
                None => {
                    let mut buffered = self.pending_allocation_ws.lock().await;
                    if buffered.len() >= 512 && !buffered.contains_key(gid) {
                        buffered.clear();
                    }
                    buffered.insert(gid.to_string(), (pending, Instant::now()));
                    None
                }
            }
        };
        if let Some(mapping) = mapping {
            self.observe_aria2_allocation_inner(gid, &mapping, pending, None, true)
                .await;
        }
    }

    async fn apply_buffered_allocation_ws_locked(
        &self,
        id: &str,
        epoch: u64,
        pending: bool,
        ws_timestamp: Instant,
    ) {
        let Some(generation) = self.registered_lifecycle_generation(id).await else {
            return;
        };
        if pending {
            self.aria2_allocation_ws_started_at
                .lock()
                .await
                .insert(id.to_string(), ws_timestamp);
            self.aria2_allocation_ws_completed_at
                .lock()
                .await
                .remove(id);
        } else {
            self.aria2_allocation_ws_started_at.lock().await.remove(id);
            self.aria2_allocation_ws_completed_at
                .lock()
                .await
                .insert(id.to_string(), ws_timestamp);
        }
        let changed = {
            let mut entries = self.aria2_allocation_pending.lock().await;
            if pending {
                entries.insert(id.to_string(), (epoch, generation)) != Some((epoch, generation))
            } else {
                entries.remove(id).is_some()
            }
        };
        if changed {
            self.emit_allocation_event(id, pending, generation);
        }
    }

    async fn observe_aria2_allocation_inner(
        &self,
        gid: &str,
        mapping: &Aria2GidMapping,
        pending: bool,
        poll_started_at: Option<Instant>,
        from_ws: bool,
    ) {
        let _guard = self.acquire_aria2_control(&mapping.id).await;
        if !self.is_current_aria2_gid_mapping(gid, mapping)
            || !self.is_aria2_control_epoch_current(&mapping.id, mapping.epoch).await {
            return;
        }
        let Some(generation) = self.registered_lifecycle_generation(&mapping.id).await else { return; };
        if from_ws {
            let now = Instant::now();
            if pending {
                self.aria2_allocation_ws_started_at
                    .lock()
                    .await
                    .insert(mapping.id.clone(), now);
                self.aria2_allocation_ws_completed_at
                    .lock()
                    .await
                    .remove(&mapping.id);
            } else {
                self.aria2_allocation_ws_started_at
                    .lock()
                    .await
                    .remove(&mapping.id);
                self.aria2_allocation_ws_completed_at
                    .lock()
                    .await
                    .insert(mapping.id.clone(), now);
            }
        }
        if let Some(polled_at) = poll_started_at {
            if !pending {
                if self
                    .aria2_allocation_ws_started_at
                    .lock()
                    .await
                    .get(&mapping.id)
                    .is_some_and(|ws_started| *ws_started > polled_at)
                {
                    return;
                }
            } else if self
                .aria2_allocation_ws_completed_at
                .lock()
                .await
                .get(&mapping.id)
                .is_some_and(|ws_completed| *ws_completed > polled_at)
            {
                return;
            }
        }
        let changed = {
            let mut entries = self.aria2_allocation_pending.lock().await;
            if pending {
                entries.insert(mapping.id.clone(), (mapping.epoch, generation)) != Some((mapping.epoch, generation))
            } else {
                entries.remove(&mapping.id).is_some()
            }
        };
        if !pending {
            self.aria2_allocation_ws_started_at
                .lock()
                .await
                .remove(&mapping.id);
        }
        if changed {
            self.emit_allocation_event(&mapping.id, pending, generation);
        }
    }

    pub async fn complete_aria2_allocation_for_gid(&self, gid: &str, downloaded_bytes: u64) {
        // Aria2 reports an active GID with completedLength=0 while it is still
        // creating preallocated files. That observation is not native
        // transfer progress and must not hide the allocation phase.
        if downloaded_bytes == 0 || self.aria2_allocation_telemetry_available() {
            return;
        }
        let mapping = {
            let _gid_state = self.aria2_gid_state.lock().await;
            if self.is_aria2_gid_ignored_locked(gid).await {
                return;
            }
            let Some(mapping) = self.aria2_gid_mapping(gid) else {
                let mut starts = self.pending_download_starts.lock().await;
                if starts.len() < MAX_PENDING_DOWNLOAD_STARTS {
                    starts.insert(gid.to_string());
                }
                return;
            };
            mapping
        };
        if self.aria2_is_torrent(&mapping.id).await { return; }
        if !self
            .is_current_aria2_gid_mapping(gid, &mapping)
            || !self
                .is_aria2_control_epoch_current(&mapping.id, mapping.epoch)
                .await
        {
            return;
        }
        self.clear_aria2_allocation_for_epoch(&mapping.id, mapping.epoch)
            .await;
    }

    pub async fn handle_aria2_download_start(&self, gid: &str, downloaded_bytes: u64) {
        // Aria2 can publish onDownloadStart before it finishes creating
        // preallocated files. A zero-byte start is therefore not native
        // transfer progress and must leave the allocation phase visible.
        if downloaded_bytes == 0 || self.aria2_allocation_telemetry_available() {
            return;
        }
        let mapping = {
            let _gid_state = self.aria2_gid_state.lock().await;
            if self.is_aria2_gid_ignored_locked(gid).await {
                return;
            }
            let Some(mapping) = self.aria2_gid_mapping(gid) else {
                let mut starts = self.pending_download_starts.lock().await;
                if starts.len() < MAX_PENDING_DOWNLOAD_STARTS {
                    starts.insert(gid.to_string());
                }
                return;
            };
            mapping
        };
        if self.aria2_is_torrent(&mapping.id).await { return; }
        if !self
            .is_current_aria2_gid_mapping(gid, &mapping)
            || !self
                .is_aria2_control_epoch_current(&mapping.id, mapping.epoch)
                .await
        {
            return;
        }
        self.clear_aria2_allocation_for_epoch(&mapping.id, mapping.epoch)
            .await;
    }

    /// Resize the global concurrency limit. Grow adds permits immediately;
    /// shrink records a retirement debt honored lazily by the dispatcher.
    /// Serialized by `capacity_lock` so concurrent shrink + grow cannot
    /// transiently over-admit semaphore permits.
    pub fn set_capacity(&self, new_target: usize) {
        let _capacity_guard = self
            .capacity_lock
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let prev_target = self.target_capacity.swap(new_target, Ordering::Relaxed);
        if new_target == prev_target {
            return;
        }
        if new_target > prev_target {
            let mut delta = new_target - prev_target;
            loop {
                let debt = self.slots_to_retire.load(Ordering::Relaxed);
                let to_deduct = std::cmp::min(debt, delta);
                if self
                    .slots_to_retire
                    .compare_exchange_weak(
                        debt,
                        debt - to_deduct,
                        Ordering::Relaxed,
                        Ordering::Relaxed,
                    )
                    .is_ok()
                {
                    delta -= to_deduct;
                    break;
                }
            }
            if delta > 0 {
                self.semaphore.add_permits(delta);
            }
            self.notify.notify_waiters();
        } else {
            let delta = prev_target - new_target;
            self.slots_to_retire.fetch_add(delta, Ordering::Relaxed);
            self.notify.notify_waiters();
        }
    }

    /// Test accessor for the retirement debt counter.
    pub fn slots_to_retire_load(&self) -> usize {
        self.slots_to_retire.load(Ordering::Relaxed)
    }

    /// The long-running dispatcher. One instance is spawned in setup().
    /// It scans for a queue with capacity before reserving the global slot, so
    /// a saturated front queue cannot block later eligible queues.
    fn removal_requested(&self, id: &str) -> bool {
        let Some(db) = self.app_handle.try_state::<crate::db::DbState>() else { return false; };
        let Ok(connection) = db.lock() else { return true; };
        connection.query_row("SELECT EXISTS(SELECT 1 FROM download_removal_jobs WHERE id=?1)", [id], |row| row.get::<_, bool>(0)).unwrap_or(true)
    }

    pub async fn run_dispatcher(self: Arc<Self>) {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.try_start_waiting_seed().await {
                continue;
            }
            if let Some((
                permit,
                task,
                pending_index,
                previous_cursor,
                pending_ordinal,
                handoff_guard,
            )) = self.try_admit_next_task().await
            {
                // Admission owns the global and per-queue reservation before
                // this task is spawned. Keep the dispatcher free to admit
                // other work while an Aria2 addUri call is retrying or a
                // control RPC is slow; dispatch_one retains the reservation
                // until that lifecycle reaches its own terminal path.
                let manager = Arc::clone(&self);
                tauri::async_runtime::spawn(async move {
                    manager
                        .dispatch_one(
                            permit,
                            task,
                            pending_index,
                            previous_cursor,
                            pending_ordinal,
                            handoff_guard,
                        )
                        .await;
                });
            } else {
                // This covers both an empty pending list and the case where
                // all queue/global capacity is occupied. The notification
                // future is created before inspection to close the lost-wake
                // window without polling or sleeping.
                if let Some(hold_delay) = self.next_queue_dispatch_hold_delay().await {
                    tokio::select! {
                        _ = notified => {}
                        _ = tokio::time::sleep(hold_delay) => {}
                    }
                } else {
                    notified.await;
                }
            }
        }
    }

    pub(crate) fn wake_after_exit_rejected(&self) {
        *self
            .aria2_handoff_accepting
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = true;
        self.aria2_handoff_notify.notify_waiters();
        self.notify.notify_waiters();
    }

    pub(crate) async fn wait_for_aria2_handoffs(&self) -> bool {
        loop {
            let notified = self.aria2_handoff_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            let admission_gate = self.admission_gate.lock().await;
            if self.aria2_handoff_count.load(Ordering::Acquire) == 0 {
                return true;
            }
            drop(admission_gate);
            if let Some(delay) = self.next_queue_dispatch_hold_delay().await {
                tokio::select! {
                    _ = notified => {}
                    _ = tokio::time::sleep(delay) => {}
                }
            } else {
                notified.await;
            }
        }
    }

    async fn dispatch_one(
        self: Arc<Self>,
        permit: OwnedSemaphorePermit,
        task: QueuedTask,
        pending_index: usize,
        previous_cursor: Option<String>,
        pending_ordinal: u64,
        _handoff_guard: Aria2HandoffGuard,
    ) {
        let id = task.id.clone();
        let lifecycle_generation = task.lifecycle_generation;
        if matches!(&task.kind, TaskKind::Aria2 | TaskKind::Aria2Resume { .. })
            && self.aria2_dispatch_held()
        {
            self.restore_dispatch_task_to_pending(
                pending_index,
                pending_ordinal,
                task,
                previous_cursor,
                Some(permit),
            )
            .await;
            return;
        }
        if let TaskKind::Aria2Resume { control_epoch } = task.kind {
            if self.aria2_shutdown_requested() {
                self.aria2_pending_resume_waiters
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .remove(&(id.clone(), control_epoch));
                self.forget_pending_order_ordinal(&id, lifecycle_generation)
                    .await;
                self.release_queue_reservation_for_generation(&id, lifecycle_generation)
                    .await;
                return;
            }
            if self.system_action_pending.load(Ordering::Acquire) {
                self.restore_dispatch_task_to_pending(
                    pending_index,
                    pending_ordinal,
                    task,
                    previous_cursor,
                    Some(permit),
                )
                .await;
                return;
            }
            let sender = self
                .aria2_pending_resume_waiters
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .remove(&(id.clone(), control_epoch));
            if let Some(tx) = sender {
                if tx.send(permit).is_ok() {
                    self.forget_pending_order_ordinal(&id, lifecycle_generation)
                        .await;
                    return;
                }
            }
            self.forget_pending_order_ordinal(&id, lifecycle_generation)
                .await;
            self.release_queue_reservation_for_generation(&id, lifecycle_generation)
                .await;
            return;
        }
        // Serialize activation with pause/remove/detach. The dispatcher can
        // pop a task just as a control command arrives; registering the
        // permit and active kind under the same guard prevents that command
        // from observing a half-started lifecycle.
        let control_guard = self.acquire_aria2_control(&id).await;
        if matches!(&task.kind, TaskKind::Aria2) && self.aria2_dispatch_held() {
            drop(control_guard);
            self.restore_dispatch_task_to_pending(
                pending_index,
                pending_ordinal,
                task,
                previous_cursor,
                Some(permit),
            )
            .await;
            return;
        }
        if self.app_handle.try_state::<crate::Aria2DaemonGuard>()
            .is_some_and(|guard| guard.is_shutting_down())
        {
            drop(control_guard);
            self.restore_dispatch_task_to_pending(
                pending_index,
                pending_ordinal,
                task,
                previous_cursor,
                Some(permit),
            )
                .await;
            return;
        }
        if self.removal_requested(&id) || !self
            .is_registered_generation(&id, lifecycle_generation)
            .await
        {
            self.forget_pending_order_ordinal(&id, lifecycle_generation)
                .await;
            self.release_queue_reservation_for_generation(&id, lifecycle_generation)
                .await;
            drop(control_guard);
            drop(permit);
            return;
        }

        // Activate the reservation BEFORE spawning. Uniform parking:
        // aria2's RPC returns instantly, so the permit must outlive the
        // dispatch_one call. Media runners release on exit.
        if let Err(deferred_permit) = self
            .activate_admitted_permit(&id, lifecycle_generation, permit)
            .await
        {
            if let Some(permit) = deferred_permit {
                // A system action fence arrived between admission and activation.
                // Restore the task to pending instead of dropping it into a
                // zombie Queued row.
                drop(control_guard);
                self.restore_dispatch_task_to_pending(
                    pending_index,
                    pending_ordinal,
                    task,
                    previous_cursor,
                    Some(permit),
                )
                .await;
                return;
            }
            self.forget_pending_order_ordinal(&id, lifecycle_generation)
                .await;
            drop(control_guard);
            return;
        }
        self.active_kinds
            .lock()
            .await
            .insert(id.clone(), task.kind.clone());

        let aria2_lifecycle_epoch = if matches!(&task.kind, TaskKind::Aria2) {
            // Every backend aria2 dispatch starts a new control lifecycle.
            // This invalidates retry workers left behind by a previous
            // failed or cancelled lifecycle before retry cancellation is
            // made reusable for the new task.
            let lifecycle_epoch = self.next_aria2_control_epoch(&id).await;
            self.aria2_retry_cancelled.lock().await.remove(&id);
            self.aria2_payloads
                .lock()
                .await
                .insert(id.clone(), task.payload.clone());
            self.aria2_retry_strikes.lock().await.remove(&id);
            Some(lifecycle_epoch)
        } else {
            None
        };
        if let Some(epoch) = aria2_lifecycle_epoch {
            self.begin_aria2_dispatch(&id, epoch).await;
            // Register the native allocation phase before releasing the
            // lifecycle lock. A pause/remove can otherwise invalidate this
            // dispatch in the gap and leave a stale pending marker behind
            // when the asynchronous addUri call starts.
            self.begin_aria2_allocation(
                &id,
                epoch,
                lifecycle_generation,
                &task.payload,
            )
            .await;
        }
        drop(control_guard);

        // Media runners do not receive an Aria2 GID. Their permit is already
        // active at this point, so publish their live state before spawning
        // the runner; Aria2 tasks publish only after remember_gid below.
        if matches!(&task.kind, TaskKind::Media) {
            self.emit_state_for_lifecycle(
                &id,
                DownloadStatus::Downloading,
                lifecycle_generation,
            );
        }

        match &task.kind {
            TaskKind::Aria2 => {
                let lifecycle_epoch = aria2_lifecycle_epoch
                    .expect("aria2 dispatch must initialize a control epoch");
                let recovery_epoch_before = self.aria2_recovery_epoch();
                if self.aria2_dispatch_held() {
                    let _control_guard = self.acquire_aria2_control(&id).await;
                    self.clear_aria2_allocation_for_epoch(&id, lifecycle_epoch)
                        .await;
                    self.finish_aria2_dispatch(&id, lifecycle_epoch).await;
                    self.restore_dispatch_task_to_pending(
                        pending_index,
                        pending_ordinal,
                        task,
                        previous_cursor,
                        None,
                    )
                    .await;
                    return;
                }
                let add_result = self.spawner.add_uri(&id, &task.payload).await;
                match add_result {
                    Ok(gid) => {
                        let control_guard = self.acquire_aria2_control(&id).await;
                        let cancelled = self.aria2_retry_cancelled.lock().await.contains(&id);
                        let current_lifecycle = self
                            .is_aria2_control_epoch_current(&id, lifecycle_epoch)
                            .await
                            && self.is_registered(&id).await;
                        if cancelled || !current_lifecycle {
                            self.forget_pending_order_ordinal(&id, lifecycle_generation)
                                .await;
                            drop(control_guard);
                            log::info!(
                                "aria2 dispatch cancellation [{}]: removing late gid {}",
                                id,
                                gid
                            );
                            if task.payload.is_torrent {
                                if let Err(error) = self
                                    .reconcile_aria2_torrent_ownership_for_payload(
                                        &id,
                                        &gid,
                                        &task.payload,
                                    )
                                    .await
                                {
                                    log::debug!(
                                        "aria2 dispatch cancellation [{}]: could not resolve torrent output paths for gid {}: {}",
                                        id,
                                        gid,
                                        error
                                    );
                                }
                            }
                            if let Err(error) = self.spawner.remove_uri(&gid).await {
                                log::warn!(
                                    "aria2 dispatch cancellation [{}]: failed to remove late gid {}: {}",
                                    id,
                                    gid,
                                    error
                                );
                            }
                            self.ignore_aria2_gid(&gid).await;
                            {
                                let _cleanup_guard = self.acquire_aria2_control(&id).await;
                                let still_current_lifecycle = self
                                    .is_aria2_control_epoch_current(&id, lifecycle_epoch)
                                    .await
                                    && self.is_registered(&id).await;
                                if still_current_lifecycle {
                                    self.clear_aria2_retry_state(&id).await;
                                    self.release_permit(&id).await;
                                }
                                self.clear_aria2_allocation_for_epoch(&id, lifecycle_epoch)
                                    .await;
                                self.finish_aria2_dispatch(&id, lifecycle_epoch).await;
                            }
                            return;
                        }
                        // A queued task is not a live transfer until aria2 has
                        // accepted it and Firelink has installed the GID
                        // mapping. Emitting Downloading before this point
                        // lets the UI (and a concurrent Properties pause)
                        // act on a lifecycle that does not yet exist.
                        let buffered_outcome = self.remember_gid(id.clone(), gid.clone()).await;
                        let owner_revision = self
                            .aria2_gid_mapping(&gid)
                            .map(|mapping| mapping.owner_revision)
                            .unwrap_or_default();
                        self.forget_pending_order_ordinal(&id, lifecycle_generation)
                            .await;
                        if buffered_outcome.is_none() {
                            self.emit_aria2_state_with_owner(
                                &id,
                                DownloadStatus::Downloading,
                                &gid,
                                lifecycle_epoch,
                                lifecycle_generation,
                                owner_revision,
                            )
                            .await;
                        }
                        let install_web_seeds = buffered_outcome.is_none()
                            && task.payload.is_torrent
                            && !task.payload.torrent_verify_only
                            && task.payload.torrent_web_seeds.is_some();
                        self.finish_aria2_dispatch(&id, lifecycle_epoch).await;
                        drop(control_guard);
                        if install_web_seeds {
                            if let Err(error) = self.install_initial_torrent_web_seeds(&id).await {
                                // Initial web-seed installation is a
                                // post-GID lifecycle step. Reacquire the
                                // control lock and fence the failure against
                                // the dispatch epoch before retiring the GID;
                                // an old install error must never fail a
                                // newer retry/resume lifecycle.
                                let Ok(_terminal_work) = self.enter_shutdown_terminal_work().await else {
                                    return;
                                };
                                let _control_guard = self.acquire_aria2_control(&id).await;
                                let current_gid = self.aria2_gid_for_download(&id);
                                let current = self
                                    .is_aria2_control_epoch_current(&id, lifecycle_epoch)
                                    .await
                                    && self.is_registered(&id).await
                                    && matches!(self.active_kind(&id).await, Some(TaskKind::Aria2))
                                    && current_gid.as_deref().is_some_and(|gid| {
                                        self.aria2_gid_mapping(gid).is_some_and(|mapping| {
                                            mapping.id == id && mapping.epoch == lifecycle_epoch
                                        })
                                    });
                                if current {
                                    if let Some(current_gid) = current_gid {
                                        if let Err(remove_error) = self.spawner.remove_uri(&current_gid).await {
                                            log::warn!(
                                                "aria2 dispatch web-seed failure [{}]: could not remove gid {}: {}",
                                                id,
                                                current_gid,
                                                remove_error
                                            );
                                        }
                                        self.ignore_aria2_gid(&current_gid).await;
                                    }
                                    self.apply_completion_locked_unfenced(
                                        &id,
                                        PendingOutcome::Error(format!(
                                            "could not attach Torrent web seeds: {error}"
                                        )),
                                    )
                                    .await;
                                } else {
                                    log::info!(
                                        "aria2 dispatch web-seed failure [{}]: ignoring stale install error after a newer lifecycle took ownership",
                                        id
                                    );
                                }
                                return;
                            }
                        }
                        if let Some(outcome) = buffered_outcome {
                            self.handle_aria2_pending_event(&gid, outcome).await;
                        }
                    }
                    Err(error) => {
                        let read_permanent_startup_error = || {
                            self.app_handle
                                .try_state::<crate::Aria2DaemonGuard>()
                                .and_then(|guard| {
                                    let (message, permanent) = guard.startup_failure_snapshot();
                                    permanent.then(|| {
                                        message
                                            .as_deref()
                                            .map(|detail| {
                                                format!(
                                                    "aria2 failed to start: {}",
                                                    crate::redact_sensitive_text(detail)
                                                )
                                            })
                                            .unwrap_or_else(|| "aria2 failed to start".to_string())
                                    })
                                })
                        };
                        let mut permanent_startup_error = read_permanent_startup_error();
                        let mut permanent_startup_failure =
                            is_aria2_permanent_startup_failure(&error)
                                || permanent_startup_error.is_some();
                        let mut daemon_unavailable = !permanent_startup_failure
                            && is_aria2_daemon_recovery_required(&error);
                        if daemon_unavailable {
                            // Hold later Aria2 work only if the daemon has not
                            // already recovered or failed permanently since this
                            // dispatch attempt began.
                            match self.try_hold_aria2_dispatch_for_recovery(recovery_epoch_before) {
                                Aria2RecoveryHoldOutcome::Held
                                | Aria2RecoveryHoldOutcome::DaemonAlreadyRecovered => {}
                                Aria2RecoveryHoldOutcome::PermanentStartupFailure => {
                                    permanent_startup_failure = true;
                                    daemon_unavailable = false;
                                    if permanent_startup_error.is_none() {
                                        permanent_startup_error = read_permanent_startup_error();
                                    }
                                }
                            }
                        }
                        let error = if permanent_startup_failure
                            && !is_aria2_permanent_startup_failure(&error)
                        {
                            permanent_startup_error.unwrap_or(error)
                        } else {
                            error
                        };
                        self.clear_aria2_allocation_for_epoch(&id, lifecycle_epoch)
                            .await;
                        let _control_guard = self.acquire_aria2_control(&id).await;
                        let current_lifecycle = self
                            .is_aria2_control_epoch_current(&id, lifecycle_epoch)
                            .await
                            && self.is_registered(&id).await;
                        if current_lifecycle {
                            if daemon_unavailable {
                                self.finish_aria2_dispatch(&id, lifecycle_epoch).await;
                                self.restore_dispatch_task_to_pending(
                                    pending_index,
                                    pending_ordinal,
                                    task,
                                    previous_cursor,
                                    None,
                                )
                                .await;
                                return;
                            }
                            let preflight_retry_attempt = if !permanent_startup_failure
                                && (error.contains("preflight is retryable")
                                    || is_transient_network_error(&error))
                            {
                                let mut flags = self.aria2_fallback_flags.lock().await;
                                let entry = flags.entry(id.clone()).or_default();
                                if is_aria2_ipv6_unreachable_error(&error) {
                                    entry.disable_ipv6_fallback = true;
                                }
                                if entry.preflight_retries < 2 {
                                    entry.preflight_retries += 1;
                                    Some(entry.preflight_retries)
                                } else {
                                    None
                                }
                            } else {
                                None
                            };
                            if let Some(attempt) = preflight_retry_attempt {
                                // The handoff and dispatch remain visible to shutdown and
                                // removal during backoff. Reacquire control before restoring.
                                drop(_control_guard);
                                tokio::time::sleep(Duration::from_millis(500 * u64::from(attempt))).await;
                                let _control_guard = self.acquire_aria2_control(&id).await;
                                self.finish_aria2_dispatch(&id, lifecycle_epoch).await;
                                if !self.is_aria2_control_epoch_current(&id, lifecycle_epoch).await
                                    || !self.is_registered(&id).await
                                {
                                    self.forget_pending_order_ordinal(&id, lifecycle_generation).await;
                                    return;
                                }
                                self.restore_dispatch_task_to_pending(
                                    pending_index,
                                    pending_ordinal,
                                    task,
                                    previous_cursor,
                                    None,
                                )
                                .await;
                                return;
                            }
                            self.forget_pending_order_ordinal(&id, lifecycle_generation)
                                .await;
                            self.next_aria2_control_epoch(&id).await;
                            self.cancel_aria2_retries(&id).await;
                            self.clear_aria2_retry_state(&id).await;
                            self.release_permit(&id).await;
                            self.release_registered_id(&id).await;
                            self.emit_failed(&id, error, lifecycle_generation);
                        } else {
                            self.forget_pending_order_ordinal(&id, lifecycle_generation)
                                .await;
                            log::info!(
                                "aria2 dispatch [{}]: ignoring stale addUri failure after a newer lifecycle took ownership",
                                id
                            );
                        }
                        self.finish_aria2_dispatch(&id, lifecycle_epoch).await;
                    }
                }
            }
            TaskKind::Aria2Resume { .. } => unreachable!("Aria2Resume handled before permit activation"),
            TaskKind::Media => {
                self.forget_pending_order_ordinal(&id, lifecycle_generation)
                    .await;
                let producer_lease = self
                    .app_handle
                    .try_state::<crate::AppState>()
                    .map(|state| Arc::clone(&state.shutdown_terminal_barrier));
                let producer_lease = match producer_lease {
                    Some(barrier) => match barrier.enter().await {
                        Some(lease) => Some(lease),
                        None => {
                            self.release_permit_for_generation(&id, lifecycle_generation)
                                .await;
                            self.release_registered_id_for_generation(&id, lifecycle_generation)
                                .await;
                            return;
                        }
                    },
                    None => None,
                };
                let this = Arc::clone(&self);
                let payload = task.payload.clone();
                let id_for_task = id.clone();
                tauri::async_runtime::spawn(async move {
                    let _producer_lease = producer_lease;
                    let outcome = this
                        .spawner
                        .run_media(&id_for_task, &payload, lifecycle_generation)
                        .await;
                    this.finish_runner(&id_for_task, lifecycle_generation, outcome)
                        .await;
                });
            }
        }
    }

    pub(crate) async fn media_payload_completed(&self, id: &str, generation: u64) -> bool {
        self.media_completed_generations.lock().await.get(id).copied() == Some(generation)
    }

    pub(crate) async fn record_media_terminal_outcome(
        &self,
        id: &str,
        generation: u64,
        outcome: MediaTerminalOutcome,
    ) {
        self.media_terminal_outcomes
            .lock()
            .await
            .insert(id.to_string(), (generation, outcome));
    }

    pub(crate) async fn media_terminal_outcome(
        &self,
        id: &str,
        generation: u64,
    ) -> Option<MediaTerminalOutcome> {
        self.media_terminal_outcomes
            .lock()
            .await
            .get(id)
            .filter(|(current_generation, _)| *current_generation == generation)
            .map(|(_, outcome)| *outcome)
    }

    pub(crate) async fn clear_media_terminal_outcome(&self, id: &str, generation: u64) {
        let mut outcomes = self.media_terminal_outcomes.lock().await;
        if outcomes
            .get(id)
            .is_some_and(|(current_generation, _)| *current_generation == generation)
        {
            outcomes.remove(id);
        }
        drop(outcomes);
        let mut completed = self.media_completed_generations.lock().await;
        if completed.get(id).copied() == Some(generation) {
            completed.remove(id);
        }
    }

    async fn clear_media_terminal_state(&self, id: &str) {
        self.media_terminal_outcomes.lock().await.remove(id);
        self.media_completed_generations.lock().await.remove(id);
    }

    fn clear_shutdown_completion_journal(&self, id: &str) -> Result<(), String> {
        if let Some(database) = self.app_handle.try_state::<crate::db::DbState>() {
            let mut connection = database.lock()?;
            crate::db::clear_shutdown_terminal(&mut connection, id)?;
        }
        if let Some(shutdown_guard) = self.app_handle.try_state::<crate::Aria2DaemonGuard>() {
            shutdown_guard.clear_shutdown_journal_failure_for(id);
        }
        Ok(())
    }

    fn persist_shutdown_completion_journal(&self, id: &str, lifecycle_generation: u64) {
        let Some(shutdown_guard) = self.app_handle.try_state::<crate::Aria2DaemonGuard>() else {
            return;
        };
        if !shutdown_guard.is_shutting_down() {
            return;
        }
        shutdown_guard.note_shutdown_terminal_event();
        let result = self
            .app_handle
            .try_state::<crate::db::DbState>()
            .ok_or_else(|| "persistence state is unavailable".to_string())
            .and_then(|database| {
                let mut connection = database.lock()?;
                crate::db::record_shutdown_terminal(&mut connection, id, lifecycle_generation)
            });
        if result.is_err() {
            shutdown_guard.mark_shutdown_journal_failed(id, lifecycle_generation);
            log::error!(
                "could not persist shutdown completion journal [id={} lifecycle_generation={}]",
                id,
                lifecycle_generation
            );
        }
    }

    fn persist_completed_removal_payload(&self, id: &str) -> Result<(), String> {
        if !self.removal_requested(id) { return Ok(()); }
        if let Some(db) = self.app_handle.try_state::<crate::db::DbState>() {
            crate::db::mutate_download(&mut *db.lock()?, id, db.is_portable(), |row| {
                row.insert("status".into(), serde_json::json!("completed"));
                Ok(())
            })?;
        }
        Ok(())
    }

    /// Terminal handler for non-aria2 transfers. Emits state and frees the permit.
    /// Intentional cancellation is silent, but still releases backend ownership.
    /// Note: `id` is the frontend download UUID, which survives indefinitely as
    /// the terminal state.
    async fn finish_runner(
        self: Arc<Self>,
        id: &str,
        lifecycle_generation: u64,
        outcome: Result<(), String>,
    ) {
        // Completion and pause/remove/detach must observe one ordered
        // lifecycle. The media dispatch holds a producer lease across both
        // run_media and this reconciliation, so shutdown cannot finalize while
        // a producer is between its result and terminal update.
        let _control_guard = self.acquire_aria2_control(id).await;
        if !self.is_registered_generation(id, lifecycle_generation).await {
            log::info!(
                "media runner [{}]: ignoring stale terminal outcome for lifecycle {}",
                id,
                lifecycle_generation
            );
            self.release_permit_for_generation(id, lifecycle_generation).await;
            return;
        }

        match outcome {
            Ok(()) => {
                self.persist_shutdown_completion_journal(id, lifecycle_generation);
                if let Err(error) = self.persist_completed_removal_payload(id) {
                    // The output is already complete. Do not leak the permit
                    // or leave the lifecycle registered because an auxiliary
                    // removal-state write failed.
                    log::error!("could not persist media completion during removal [id={}]: {}", id, error);
                }
                let completed_with_file = crate::download_ownership::primary_path_for_id(
                    &self.app_handle,
                    id,
                )
                .ok()
                .flatten()
                .and_then(|path| path.file_name().and_then(|name| name.to_str()).map(str::to_owned))
                .is_some_and(|file_name| {
                    use tauri::Emitter;
                    self.app_handle
                        .emit(
                            "download-state",
                            DownloadStateEvent::completed_with_file(id, file_name)
                                .with_lifecycle_generation(lifecycle_generation),
                        )
                        .is_ok()
                });
                if !completed_with_file {
                    self.emit_state_for_lifecycle(
                        id,
                        DownloadStatus::Completed,
                        lifecycle_generation,
                    );
                }
                self.release_registered_id_for_generation(id, lifecycle_generation)
                    .await;
            }
            Err(error) if error == MEDIA_RUN_CANCELLED => {
                self.release_registered_id_for_generation(id, lifecycle_generation)
                    .await;
            }
            Err(error) => {
                self.emit_failed(id, error, lifecycle_generation);
                self.release_registered_id_for_generation(id, lifecycle_generation)
                    .await;
            }
        }
        self.release_permit_for_generation(id, lifecycle_generation)
            .await;
    }

    fn emit_failed(&self, id: &str, error: String, lifecycle_generation: u64) {
        use tauri::Emitter;
        let event = DownloadStateEvent::failed(id, error)
            .with_lifecycle_generation(lifecycle_generation);
        let _ = self.app_handle.emit("download-state", event);
    }

    fn emit_failed_with_progress(
        &self,
        id: &str,
        error: String,
        progress: Option<DownloadStateProgress>,
        aria2_owner: Option<(String, u64, u64, u64)>,
    ) {
        use tauri::Emitter;
        let mut event = DownloadStateEvent::failed(id, error);
        if let Some((gid, lifecycle_generation, control_epoch, owner_revision)) = aria2_owner {
            event = event.with_aria2_owner(
                gid,
                lifecycle_generation,
                control_epoch,
                owner_revision,
            );
        }
        if let Some(progress) = progress {
            event = event.with_progress(progress);
        }
        let _ = self
            .app_handle
            .emit("download-state", event);
    }

    fn emit_paused_with_error_and_progress(
        &self,
        id: &str,
        error: String,
        progress: Option<DownloadStateProgress>,
        aria2_owner: Option<(String, u64, u64, u64)>,
    ) {
        use tauri::Emitter;
        let mut event = DownloadStateEvent::paused_with_error(id, error);
        if let Some((gid, lifecycle_generation, control_epoch, owner_revision)) = aria2_owner {
            event = event.with_aria2_owner(
                gid,
                lifecycle_generation,
                control_epoch,
                owner_revision,
            );
        }
        if let Some(progress) = progress {
            event = event.with_progress(progress);
        }
        let _ = self.app_handle.emit(
            "download-state",
            event,
        );
    }

    /// Store gid -> id and return any buffered terminal event for the caller
    /// to reconcile against the correct event path. In particular, buffered
    /// errors must still pass through transient retry classification.
    pub async fn remember_gid(&self, id: String, gid: String) -> Option<PendingAria2Outcome> {
        // A new GID starts a fresh Aria2 observation. In particular, a
        // missing-GID recovery or retry must not inherit the handoff deadline
        // of the retired magnet metadata parent.
        self.clear_aria2_magnet_handoff(&id).await;
        self.aria2_magnet_payload_gids.lock().await.remove(&id);
        let epoch = self.current_aria2_control_epoch(&id).await;
        let buffered_outcome = {
            let _gid_state = self.aria2_gid_state.lock().await;
            let owner_revision = self.next_aria2_owner_revision(&id).await;
            let mut replaced_gids = Vec::new();
            {
                let mut gids = self.aria2_gids.write().unwrap();
                gids.retain(|existing_gid, existing_id| {
                    let keep = existing_id.id != id.as_str() || existing_gid == &gid;
                    if !keep {
                        replaced_gids.push(existing_gid.clone());
                        log::warn!(
                            "aria2 gid transition [{}]: dropping stale mapping {} before storing {}",
                            id,
                            existing_gid,
                            gid
                        );
                    }
                    keep
                });
                gids.insert(
                    gid.clone(),
                    Aria2GidMapping {
                        id: id.clone(),
                        epoch,
                        owner_revision,
                    },
                );
            }

            self.unignore_aria2_gid_locked(&gid).await;
            for replaced_gid in &replaced_gids {
                self.ignore_aria2_gid_locked(replaced_gid).await;
            }
            let mut buffered = self.pending_completion.lock().await;
            for replaced_gid in &replaced_gids {
                buffered.remove(replaced_gid);
            }
            let mut buffered_alloc = self.pending_allocation_ws.lock().await;
            for replaced_gid in &replaced_gids {
                buffered_alloc.remove(replaced_gid);
            }
            let buffered_allocation = buffered_alloc.remove(&gid);
            drop(buffered_alloc);
            (buffered.remove(&gid).map(|(_buf_id, outcome)| outcome), buffered_allocation)
        };
        let (buffered_outcome, buffered_allocation) = buffered_outcome;
        let start_buffered = self
            .pending_download_starts
            .lock()
            .await
            .remove(&gid);
        if let Some((pending, ws_ts)) = buffered_allocation {
            self.apply_buffered_allocation_ws_locked(&id, epoch, pending, ws_ts)
                .await;
        } else if start_buffered {
            self.clear_aria2_allocation_for_epoch(&id, epoch).await;
        }
        let retry_strike = self.aria2_retry_strike(&id).await;
        log::info!(
            "aria2 gid transition [stage=gid_transition id={} gid={} epoch={} retry_strike={} action=mapped]",
            id,
            gid,
            epoch,
            retry_strike
        );
        buffered_outcome
    }

    /// Rebind an existing paused GID to the new lifecycle created by resume.
    /// The GID remains stable across aria2.pause/unpause, but its previous
    /// epoch must not be reused after a pause invalidated that lifecycle.
    pub async fn rebind_aria2_gid_epoch(
        &self,
        id: &str,
        gid: &str,
        epoch: u64,
        owner_revision: u64,
    ) -> bool {
        if self.current_aria2_owner_revision(id).await != owner_revision {
            return false;
        }
        let _gid_state = self.aria2_gid_state.lock().await;
        if self.current_aria2_owner_revision(id).await != owner_revision {
            return false;
        }
        {
            let mut gids = self.aria2_gids.write().unwrap();
            let Some(mapping) = gids.get_mut(gid) else {
                return false;
            };
            if mapping.id != id {
                return false;
            }
            mapping.epoch = epoch;
            mapping.owner_revision = owner_revision;
        }
        if let Some(options) = self.aria2_connection_options.lock().await.get_mut(id) {
            options.epoch = epoch;
        }
        if self.aria2_gid_for_download(id).as_deref() == Some(gid) {
            if let Some(payload_mapping) = self.aria2_magnet_payload_gids.lock().await.get_mut(id) {
                if payload_mapping.id == id {
                    payload_mapping.epoch = epoch;
                    payload_mapping.owner_revision = owner_revision;
                }
            }
        }
        true
    }

    /// Apply an aria2 completion outcome: release permit + emit state.
    pub async fn apply_completion(&self, id: &str, outcome: PendingOutcome) {
        let Ok(_terminal_work) = self.enter_shutdown_terminal_work().await else {
            return;
        };
        let _control_guard = self.acquire_aria2_control(id).await;
        self.apply_completion_locked_unfenced(id, outcome).await;
    }

    /// Apply a terminal outcome while the caller owns the download control
    /// lock and has already entered `ShutdownTerminalBarrier`.
    pub(crate) async fn apply_completion_locked_unfenced(&self, id: &str, outcome: PendingOutcome) {
        self.apply_completion_locked_with_progress_unfenced(id, outcome, None)
            .await;
    }

    pub(crate) async fn apply_completion_locked_with_progress_unfenced(
        &self,
        id: &str,
        outcome: PendingOutcome,
        progress: Option<DownloadStateProgress>,
    ) {
        let terminal_lifecycle_generation = self
            .registered_lifecycle_generation(id)
            .await
            .unwrap_or_default();
        let terminal_owner = self.aria2_gid_for_download(id).and_then(|gid| {
            self.aria2_gid_mapping(&gid).and_then(|mapping| {
                (mapping.id == id).then_some((
                    gid,
                    terminal_lifecycle_generation,
                    mapping.epoch,
                    mapping.owner_revision,
                ))
            })
        });
        self.clear_aria2_magnet_handoff(id).await;
        self.clear_aria2_allocation(id).await;
        if matches!(&outcome, PendingOutcome::Complete) {
            self.capture_torrent_verification_evidence(id).await;
        }
        let (verification_restore_status, verification_only, verification_observed) = {
            let payloads = self.aria2_payloads.lock().await;
            payloads
                .get(id)
                .filter(|payload| payload.torrent_verify_only)
                .map(|payload| {
                    (
                        payload.torrent_verify_restore_status.clone(),
                        true,
                        payload.torrent_verified_length.is_some(),
                    )
                })
                .unwrap_or((None, false, false))
        };
        if matches!(outcome, PendingOutcome::Complete | PendingOutcome::Seeding)
            && !(verification_only && !verification_observed)
            && self.persist_completed_removal_payload(id).is_err()
        {
            log::error!("could not persist completion during removal [id={}]", id);
            return;
        }
        let outcome = match outcome {
            PendingOutcome::Complete if verification_only && !verification_observed => {
                PendingOutcome::Error(
                    "Torrent integrity verification did not produce a complete hash-check result"
                        .to_string(),
                )
            }
            PendingOutcome::Seeding if self.aria2_torrent_seeding_requested(id).await => {
                if !self.seed_capacity_enabled() {
                    // Keep a budget record even when the legacy single-pool
                    // mode is active. If the user enables separate seed
                    // capacity while this Torrent is already seeding, the
                    // existing seeder must be counted before admitting new
                    // seeders.
                    self.record_seed_started(id).await;
                    self.emit_current_aria2_state(id, DownloadStatus::Seeding)
                        .await;
                    return;
                }
                match self.admit_seed_after_completion(id).await {
                    SeedAdmissionOutcome::Seeding => {
                        self.emit_current_aria2_state(id, DownloadStatus::Seeding)
                            .await;
                        return;
                    }
                    SeedAdmissionOutcome::Waiting => {
                        let remaining = self
                            .aria2_payloads
                            .lock()
                            .await
                            .get(id)
                            .and_then(|payload| payload.torrent_seed_remaining);
                        self.emit_waiting_to_seed(id, remaining).await;
                        return;
                    }
                    SeedAdmissionOutcome::Complete => PendingOutcome::Complete,
                }
            }
            // `onBtDownloadComplete` means that Aria2 is still seeding. If
            // Firelink has no seeding policy for this payload, reconcile it
            // as terminal so a daemon-side default or stale event cannot
            // strand the GID and permit.
            PendingOutcome::Seeding => PendingOutcome::Complete,
            other => other,
        };
        let restored_status = if verification_only {
            if verification_restore_status.as_deref() == Some("completed") {
                DownloadStatus::Completed
            } else {
                DownloadStatus::Paused
            }
        } else {
            match verification_restore_status.as_deref() {
                Some("paused") => DownloadStatus::Paused,
                Some("failed") => DownloadStatus::Failed,
                Some("ready") => DownloadStatus::Ready,
                Some("staged") => DownloadStatus::Staged,
                Some("completed") => DownloadStatus::Completed,
                _ => DownloadStatus::Completed,
            }
        };
        if matches!(&outcome, PendingOutcome::Complete)
            && matches!(restored_status, DownloadStatus::Completed)
        {
            if let Some(lifecycle_generation) = self.registered_lifecycle_generation(id).await {
                self.persist_shutdown_completion_journal(id, lifecycle_generation);
            }
        }
        if let Some(gid) = self.aria2_gid_for_download(id) {
            if let Err(error) = self.reconcile_aria2_torrent_ownership(id, &gid).await {
                log::debug!(
                    "aria2 torrent ownership [{}]: could not resolve files for gid {}: {}",
                    id,
                    gid,
                    error
                );
            }
        }
        // A terminal event invalidates every delayed retry or control worker
        // from the previous lifecycle before releasing its permit.
        self.next_aria2_control_epoch(id).await;
        self.cancel_aria2_retries(id).await;
        let torrent_removal_requested = self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .is_some_and(|payload| payload.is_torrent && payload.torrent_remove_unselected_file);
        match outcome {
            PendingOutcome::Complete => {
                self.forget_torrent_telemetry(id).await;
                self.clear_aria2_retry_state(id).await;
                self.forget_aria2_gid(id).await;
                if torrent_removal_requested {
                    match crate::download_ownership::clear_torrent_removal_paths_if_absent(
                        &self.app_handle,
                        id,
                    ) {
                        Ok(true) => {}
                        Ok(false) => {
                            log::warn!(
                                "aria2 torrent removal reservation [{}]: keeping paths reserved because Aria2 cleanup was not observed",
                                id
                            );
                        }
                        Err(error) => {
                            log::warn!(
                                "aria2 torrent removal reservation [{}]: could not verify cleanup: {}",
                                id,
                                error
                            );
                        }
                    }
                }
                self.release_registered_id(id).await;
                self.release_permit(id).await;
                let mut event = DownloadStateEvent::new(id, restored_status);
                if let Some((gid, lifecycle_generation, control_epoch, owner_revision)) =
                    terminal_owner.clone()
                {
                    event = event.with_aria2_owner(
                        gid,
                        lifecycle_generation,
                        control_epoch,
                        owner_revision,
                    );
                }
                if let Some(progress) = progress {
                    event = event.with_progress(progress);
                }
                use tauri::Emitter;
                let _ = self.app_handle.emit("download-state", event);
            }
            PendingOutcome::Error(error) => {
                self.forget_torrent_telemetry(id).await;
                let terminal_gid = self
                    .aria2_gid_for_download(id)
                    .unwrap_or_else(|| "<none>".to_string());
                let terminal_epoch = self
                    .aria2_gid_for_download(id)
                    .and_then(|gid| self.aria2_gid_mapping(&gid).map(|mapping| mapping.epoch))
                    .unwrap_or(self.current_aria2_control_epoch(id).await);
                let retry_strike = self
                    .aria2_retry_strikes
                    .lock()
                    .await
                    .get(id)
                    .copied()
                    .unwrap_or_default();
                let requested_connections = self
                    .aria2_requested_connections(id)
                    .await
                    .unwrap_or(DOWNLOAD_CONNECTIONS_MIN);
                let effective_connections = self
                    .aria2_effective_connections(id, terminal_epoch)
                    .await
                    .unwrap_or(requested_connections);
                if !verification_only && error.to_ascii_lowercase().contains("checksum") {
                    log::warn!("Checksum error detected for {}, cleaning up assets", id);
                    if let Ok(paths) =
                        crate::download_ownership::owned_paths_for_id(&self.app_handle, id)
                    {
                        for path in paths {
                            let _ = crate::remove_download_assets(&path, &self.app_handle).await;
                        }
                    }
                }

                let error = if verification_only {
                    format!(
                        "Torrent integrity verification failed; resume the Torrent to repair it: {error}"
                    )
                } else {
                    error
                };

                self.clear_aria2_retry_state(id).await;
                self.forget_aria2_gid(id).await;
                if torrent_removal_requested {
                    match crate::download_ownership::clear_torrent_removal_paths_if_absent(
                        &self.app_handle,
                        id,
                    ) {
                        Ok(true) => {}
                        Ok(false) => log::warn!(
                            "aria2 torrent removal reservation [{}]: keeping paths reserved because cleanup was not observed after failure",
                            id
                        ),
                        Err(clear_error) => log::warn!(
                            "aria2 torrent removal reservation [{}]: could not verify cleanup after terminal failure: {}",
                            id,
                            clear_error
                        ),
                    }
                }
                self.release_registered_id(id).await;
                self.release_permit(id).await;
                if verification_only {
                    self.emit_paused_with_error_and_progress(
                        id,
                        error,
                        progress,
                        terminal_owner.clone(),
                    );
                } else {
                    let aria2_code = aria2_error_code(&error).unwrap_or_else(|| "none".to_string());
                    log::error!(
                        "aria2 terminal [stage=terminal id={} gid={} epoch={} retry_strike={} requested_connections={} effective_connections={} error_class={} aria2_error_code={}]",
                        id,
                        terminal_gid,
                        terminal_epoch,
                        retry_strike,
                        requested_connections,
                        effective_connections,
                        network_error_class(&error),
                        aria2_code
                    );
                    self.emit_failed_with_progress(id, error, progress, terminal_owner.clone());
                }
            }
            PendingOutcome::Seeding => unreachable!("seeding outcomes are normalized before terminal cleanup"),
        }
    }

    pub async fn clear_aria2_retry_state(&self, id: &str) {
        self.clear_aria2_magnet_handoff(id).await;
        self.aria2_magnet_payload_gids.lock().await.remove(id);
        self.aria2_payloads.lock().await.remove(id);
        self.aria2_retry_strikes.lock().await.remove(id);
        self.aria2_fallback_flags.lock().await.remove(id);
        self.aria2_connection_options.lock().await.remove(id);
    }

    pub async fn cancel_aria2_retries(&self, id: &str) {
        self.aria2_retry_cancelled
            .lock()
            .await
            .insert(id.to_string());
        self.aria2_retry_cancel_notify.notify_waiters();
        self.notify.notify_waiters();
    }

    pub async fn allow_aria2_retries(&self, id: &str) {
        self.aria2_retry_cancelled.lock().await.remove(id);
    }

    /// A user-initiated resume starts a new retry lifecycle while retaining
    /// the paused Aria2 payload/GID. Reset only the strike budget here; the
    /// payload is still needed for the same-GID resume path.
    pub async fn reset_aria2_retry_strikes(&self, id: &str) {
        self.aria2_retry_strikes.lock().await.remove(id);
    }

    async fn note_aria2_magnet_handoff(
        &self,
        id: &str,
        parent_gid: &str,
        epoch: u64,
    ) -> bool {
        let mut handoffs = self.aria2_magnet_handoffs.lock().await;
        let state = handoffs
            .entry(id.to_string())
            .or_insert_with(|| Aria2MagnetHandoffState {
                parent_gid: parent_gid.to_string(),
                epoch,
                started_at: Instant::now(),
            });
        if state.parent_gid != parent_gid || state.epoch != epoch {
            *state = Aria2MagnetHandoffState {
                parent_gid: parent_gid.to_string(),
                epoch,
                started_at: Instant::now(),
            };
        }
        state.started_at.elapsed() >= ARIA2_MAGNET_CHILD_HANDOFF_TIMEOUT
    }

    async fn clear_aria2_magnet_handoff(&self, id: &str) {
        self.aria2_magnet_handoffs.lock().await.remove(id);
    }

    async fn remove_aria2_magnet_parent_result(&self, gid: &str) {
        let Some(_handoff_guard) = self.wait_for_aria2_handoff().await else {
            return;
        };
        let Some(state) = self.app_handle.try_state::<crate::AppState>() else {
            return;
        };
        let port = state
            .aria2_port
            .load(std::sync::atomic::Ordering::Relaxed);
        let secret = state.aria2_secret.clone();
        drop(state);
        for attempt in 1..=3 {
            match crate::rpc_call(
                port,
                &secret,
                "aria2.removeDownloadResult",
                serde_json::json!([gid]),
            )
            .await
            {
                Ok(result) if result.as_str() == Some(gid) => return,
                Ok(result) => {
                    log::debug!(
                        "aria2 magnet handoff [stage=cleanup gid={} attempt={} result=unexpected_return value={}]",
                        gid,
                        attempt,
                        crate::redact_sensitive_text(&result.to_string())
                    );
                    return;
                }
                Err(_error) if attempt < 3 => {
                    tokio::time::sleep(Duration::from_millis(50 * attempt as u64)).await;
                }
                Err(error) => log::debug!(
                    "aria2 magnet handoff [stage=cleanup gid={} attempts={} result=deferred error_class={} error_code={}]",
                    gid,
                    attempt,
                    network_error_class(&error),
                    diagnostic_error_code(&error)
                ),
            }
        }
    }

    fn strip_magnet_base_dir(
        file_path: &std::path::Path,
        base_dir: &std::path::Path,
    ) -> Option<std::path::PathBuf> {
        if let Ok(rel) = file_path.strip_prefix(base_dir) {
            return Some(rel.to_path_buf());
        }
        let canonical_base = std::fs::canonicalize(base_dir).ok();
        for candidate_dir in [Some(base_dir), canonical_base.as_deref()]
            .into_iter()
            .flatten()
        {
            for ancestor in file_path.ancestors() {
                let matches_candidate = crate::platform::paths_equal(ancestor, candidate_dir)
                    || std::fs::canonicalize(ancestor)
                        .ok()
                        .as_deref()
                        .is_some_and(|canonical_ancestor| {
                            crate::platform::paths_equal(canonical_ancestor, candidate_dir)
                        });
                if matches_candidate {
                    if let Ok(rel) = file_path.strip_prefix(ancestor) {
                        return Some(rel.to_path_buf());
                    }
                }
            }
        }
        None
    }

    pub fn validate_aria2_magnet_child_files(
        &self,
        id: &str,
        child_status: &serde_json::Value,
    ) -> Result<(), String> {
        let Some(files) = child_status.get("files").and_then(serde_json::Value::as_array) else {
            return Ok(());
        };
        if files.is_empty() {
            return Ok(());
        }
        let dir = child_status
            .get("dir")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let dir_path = dir.map(std::path::PathBuf::from);
        let has_db = self.app_handle.try_state::<crate::db::DbState>().is_some();
        let mut seen_paths = HashSet::new();
        let mut dir_prefixes = HashSet::new();

        for entry in files {
            let Some(raw_path) = entry
                .get("path")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            else {
                continue;
            };
            let file_path = std::path::PathBuf::from(raw_path);
            let is_anchored = file_path.is_absolute() || file_path.has_root();
            let (rel_path, ownership_check_path) = if !is_anchored {
                let check_path = dir_path
                    .as_ref()
                    .map(|base_dir| base_dir.join(&file_path))
                    .unwrap_or_else(|| file_path.clone());
                (file_path.clone(), check_path)
            } else if let Some(base_dir) = dir_path.as_ref() {
                let rel = Self::strip_magnet_base_dir(&file_path, base_dir).ok_or_else(|| {
                    "torrent magnet payload path escapes download directory".to_string()
                })?;
                (rel, file_path.clone())
            } else {
                return Err("torrent magnet payload path is missing base directory".to_string());
            };

            let mut rel_parts = Vec::new();
            for component in rel_path.components() {
                match component {
                    std::path::Component::Normal(part) => {
                        let part_str = part.to_str().ok_or_else(|| {
                            "torrent magnet payload path contains invalid UTF-8".to_string()
                        })?;
                        rel_parts.push(crate::torrent::safe_path_component(part_str, "file path")?);
                    }
                    _ => {
                        return Err(
                            "torrent magnet payload path contains unsafe components".to_string()
                        );
                    }
                }
            }
            if rel_parts.is_empty() {
                return Err("torrent magnet payload path is empty".to_string());
            }
            let normalized_lower = rel_parts.join("/").to_ascii_lowercase();
            if dir_prefixes.contains(&normalized_lower) {
                return Err("torrent magnet payload contains file/directory collision".to_string());
            }
            if !seen_paths.insert(normalized_lower) {
                return Err("torrent magnet payload contains duplicate output paths".to_string());
            }
            for i in 1..rel_parts.len() {
                let prefix = rel_parts[..i].join("/").to_ascii_lowercase();
                if seen_paths.contains(&prefix) {
                    return Err(
                        "torrent magnet payload contains file/directory collision".to_string(),
                    );
                }
                dir_prefixes.insert(prefix);
            }
            if has_db {
                if let Some(owner) =
                    crate::download_ownership::owner_for_path(&self.app_handle, &ownership_check_path)?
                {
                    if owner != id {
                        return Err(format!(
                            "torrent magnet payload path is already owned by download {owner}"
                        ));
                    }
                }
            }
        }
        Ok(())
    }

    /// Aria2 represents a direct magnet as a short metadata parent lifecycle
    /// followed by a real payload child GID. Firelink owns one download ID,
    /// permit, and lifecycle epoch, so completion of the metadata parent must
    /// be converted into an atomic mapping transfer before terminal handling.
    async fn reconcile_aria2_magnet_parent_completion(
        &self,
        id: &str,
        parent_gid: &str,
        expected_mapping: &Aria2GidMapping,
    ) -> Aria2MagnetCompletionDisposition {
        let payload = self.aria2_payloads.lock().await.get(id).cloned();
        let Some(_) = payload.filter(is_direct_magnet_payload) else {
            return Aria2MagnetCompletionDisposition::NotMetadataParent;
        };
        if !self.is_current_aria2_gid_mapping(parent_gid, expected_mapping)
            || !self
                .is_aria2_control_epoch_current(id, expected_mapping.epoch)
                .await
        {
            return Aria2MagnetCompletionDisposition::Deferred;
        }

        // A child adopted by this lifecycle is already known to be the real
        // payload. Avoid asking Aria2 for its complete file list just to prove
        // that a terminal child is not the short metadata parent.
        let adopted_payload = self
            .aria2_magnet_payload_gids
            .lock()
            .await
            .get(id)
            .is_some_and(|mapping| {
                mapping == expected_mapping
                    && self.aria2_gid_for_download(id).as_deref() == Some(parent_gid)
            });
        if adopted_payload {
            return Aria2MagnetCompletionDisposition::NotMetadataParent;
        }

        let handoff_expired = self
            .note_aria2_magnet_handoff(id, parent_gid, expected_mapping.epoch)
            .await;
        let Some(state) = self.app_handle.try_state::<crate::AppState>() else {
            return Aria2MagnetCompletionDisposition::Deferred;
        };
        let port = state
            .aria2_port
            .load(std::sync::atomic::Ordering::Relaxed);
        let secret = state.aria2_secret.clone();
        drop(state);

        let parent_status = match crate::rpc_call(
            port,
            &secret,
            "aria2.tellStatus",
            serde_json::json!([parent_gid, ["status", "followedBy", "files", "errorCode", "errorMessage"]]),
        )
        .await
        {
            Ok(status) => status,
            Err(error) => {
                log::debug!(
                    "aria2 magnet handoff [stage=parent_status id={} gid={} epoch={} result=unavailable error_class={} error_code={}]",
                    id,
                    parent_gid,
                    expected_mapping.epoch,
                    network_error_class(&error),
                    diagnostic_error_code(&error)
                );
                return if handoff_expired {
                    Aria2MagnetCompletionDisposition::Failed(
                        "Aria2 completed magnet metadata but did not expose the payload download"
                            .to_string(),
                    )
                } else {
                    Aria2MagnetCompletionDisposition::Deferred
                };
            }
        };
        let parent_status_name = parent_status
            .get("status")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let parent_has_metadata = aria2_magnet_parent_has_metadata_file(&parent_status);
        let parent_has_payload = aria2_magnet_parent_has_payload_file(&parent_status);
        let child_gids = aria2_magnet_followed_gids(&parent_status, parent_gid);
        let child_count = child_gids.len();

        // Aria2 can expose more than one followed GID. Query the bounded set
        // concurrently so a missing or slow child cannot hold the per-download
        // control lock while every 3-second RPC timeout is consumed in series.
        let child_statuses = futures_util::future::join_all(child_gids.into_iter().map(|child_gid| async {
            let result = crate::rpc_call(
                port,
                &secret,
                "aria2.tellStatus",
                serde_json::json!([child_gid, [
                    "status",
                    "belongsTo",
                    "dir",
                    "files",
                    "errorCode",
                    "errorMessage",
                    "completedLength",
                    "totalLength",
                    "uploadLength",
                    "seeder",
                    "fileAllocationPending"
                ]]),
            )
            .await;
            match result {
                Ok(status) => (child_gid, Some(status)),
                Err(error) => {
                    log::debug!(
                        "aria2 magnet handoff [stage=child_status id={} parent_gid={} child_gid={} epoch={} result=unavailable error_class={} error_code={}]",
                        id,
                        parent_gid,
                        child_gid,
                        expected_mapping.epoch,
                        network_error_class(&error),
                        diagnostic_error_code(&error)
                    );
                    (child_gid, None)
                }
            }
        })).await;

        for (child_gid, child_status) in child_statuses {
            let Some(child_status) = child_status else {
                continue;
            };
            if child_status
                .get("belongsTo")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|belongs_to| belongs_to != parent_gid)
            {
                continue;
            }
            let child_status_name = child_status
                .get("status")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if !matches!(
                child_status_name,
                "active" | "waiting" | "paused" | "complete" | "error" | "removed"
            ) {
                continue;
            }
            if let Err(validation_error) = self.validate_aria2_magnet_child_files(id, &child_status)
            {
                let _ = crate::rpc_call(
                    port,
                    &secret,
                    "aria2.forceRemove",
                    serde_json::json!([child_gid]),
                )
                .await;
                self.ignore_aria2_gid(&child_gid).await;
                self.clear_aria2_magnet_handoff(id).await;
                return Aria2MagnetCompletionDisposition::Failed(validation_error);
            }

            let child_file_allocation_pending = child_status
                .get("fileAllocationPending")
                .and_then(|value| {
                    value.as_bool().or_else(|| match value.as_str() {
                        Some("true") => Some(true),
                        Some("false") => Some(false),
                        _ => None,
                    })
                });
            let (pending_child, buffered_child_allocation, adopted_mapping) = {
                let _gid_state = self.aria2_gid_state.lock().await;
                let current_mapping = self.aria2_gid_mapping(parent_gid);
                if current_mapping.as_ref() != Some(expected_mapping) {
                    return Aria2MagnetCompletionDisposition::Deferred;
                }
                let child_owned_by_other_download = self
                    .aria2_gid_mapping(&child_gid)
                    .is_some_and(|mapping| mapping.id != id);
                if child_owned_by_other_download {
                    continue;
                }
                // Advance owner_revision on parent -> payload child handoff so
                // the frontend watermark accepts child_gid progress and terminal
                // state events instead of rejecting them as a conflicting GID.
                let next_owner_revision = self.next_aria2_owner_revision(id).await;
                let adopted_mapping = Aria2GidMapping {
                    id: expected_mapping.id.clone(),
                    epoch: expected_mapping.epoch,
                    owner_revision: next_owner_revision,
                };
                {
                    let mut gids = self.aria2_gids.write().unwrap();
                    gids.remove(parent_gid);
                    gids.insert(child_gid.clone(), adopted_mapping.clone());
                }
                self.aria2_magnet_payload_gids
                    .lock()
                    .await
                    .insert(id.to_string(), adopted_mapping.clone());
                self.unignore_aria2_gid_locked(&child_gid).await;
                self.ignore_aria2_gid_locked(parent_gid).await;
                self.pending_download_starts.lock().await.remove(&child_gid);
                let mut buffered_alloc = self.pending_allocation_ws.lock().await;
                buffered_alloc.remove(parent_gid);
                let buffered_child_allocation = buffered_alloc.remove(&child_gid);
                drop(buffered_alloc);
                let mut buffered = self.pending_completion.lock().await;
                buffered.remove(parent_gid);
                let pending_child = buffered.remove(&child_gid).map(|(_buffered_id, outcome)| outcome);
                (pending_child, buffered_child_allocation, adopted_mapping)
            };

            if let Some((pending, ws_ts)) = buffered_child_allocation {
                self.apply_buffered_allocation_ws_locked(id, adopted_mapping.epoch, pending, ws_ts)
                    .await;
            } else if child_file_allocation_pending == Some(true) {
                self.apply_buffered_allocation_ws_locked(id, adopted_mapping.epoch, true, Instant::now())
                    .await;
            }

            self.clear_aria2_magnet_handoff(id).await;
            log::info!(
                "aria2 magnet handoff [stage=gid_transition id={} parent_gid={} child_gid={} epoch={} owner_revision={} child_status={} action=adopted]",
                id,
                parent_gid,
                child_gid,
                adopted_mapping.epoch,
                adopted_mapping.owner_revision,
                child_status_name
            );
            return Aria2MagnetCompletionDisposition::Adopted(Aria2MagnetChildHandoff {
                gid: child_gid,
                status: child_status_name.to_string(),
                error: matches!(child_status_name, "error" | "removed")
                    .then(|| aria2_magnet_status_error(&child_status)),
                pending: pending_child,
            });
        }

        if matches!(parent_status_name, "error" | "removed") {
            self.clear_aria2_magnet_handoff(id).await;
            return Aria2MagnetCompletionDisposition::Failed(aria2_magnet_status_error(
                &parent_status,
            ));
        }
        if handoff_expired {
            Aria2MagnetCompletionDisposition::Failed(
                "Aria2 completed magnet metadata but did not expose the payload download"
                    .to_string(),
            )
        } else {
            log::debug!(
                "aria2 magnet handoff [stage=child_wait id={} gid={} epoch={} status={} child_count={} parent_metadata={} parent_payload={} action=deferred]",
                id,
                parent_gid,
                expected_mapping.epoch,
                parent_status_name,
                child_count,
                parent_has_metadata,
                parent_has_payload
            );
            Aria2MagnetCompletionDisposition::Deferred
        }
    }

    async fn finish_aria2_retry(&self, id: &str, gid: &str, retry_epoch: u64) {
        self.release_aria2_retry_inflight(id, retry_epoch).await;
        self.aria2_retrying_gids.lock().await.remove(gid);
    }

    async fn release_aria2_retry_inflight(&self, id: &str, retry_epoch: u64) {
        let mut inflight = self.aria2_retry_inflight.lock().await;
        if inflight.get(id).copied() == Some(retry_epoch) {
            inflight.remove(id);
        }
    }

    async fn ignore_aria2_gid(&self, gid: &str) {
        let _gid_state = self.aria2_gid_state.lock().await;
        self.ignore_aria2_gid_locked(gid).await;
    }

    async fn remove_stale_aria2_gid(&self, id: &str, gid: &str) {
        const MAX_ATTEMPTS: usize = 3;
        for attempt in 1..=MAX_ATTEMPTS {
            match self.spawner.remove_uri(gid).await {
                Ok(()) => {
                    log::info!(
                        "aria2 lifecycle cleanup [{}]: removed stale replacement gid {} on attempt {}",
                        id,
                        gid,
                        attempt
                    );
                    return;
                }
                Err(error) if attempt < MAX_ATTEMPTS => {
                    log::warn!(
                        "aria2 lifecycle cleanup [stage=cleanup id={} gid={} attempt={} result=retrying error_class={} error_code={}]",
                        id,
                        gid,
                        attempt,
                        network_error_class(&error),
                        diagnostic_error_code(&error)
                    );
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                Err(error) => {
                    log::error!(
                        "aria2 lifecycle cleanup [stage=cleanup id={} gid={} attempts={} result=failed error_class={} error_code={}]",
                        id,
                        gid,
                        MAX_ATTEMPTS,
                        network_error_class(&error),
                        diagnostic_error_code(&error)
                    );
                }
            }
        }
    }

    async fn ignore_aria2_gid_locked(&self, gid: &str) {
        const MAX_IGNORED_GIDS: usize = 1024;
        self.pending_download_starts.lock().await.remove(gid);
        let mut ignored = self.aria2_ignored_gids.lock().await;
        if !ignored.iter().any(|known| known == gid) {
            ignored.push_back(gid.to_string());
        }
        while ignored.len() > MAX_IGNORED_GIDS {
            ignored.pop_front();
        }
    }

    async fn unignore_aria2_gid_locked(&self, gid: &str) {
        self.aria2_ignored_gids
            .lock()
            .await
            .retain(|known| known != gid);
    }

    async fn is_aria2_gid_ignored_locked(&self, gid: &str) -> bool {
        self.aria2_ignored_gids
            .lock()
            .await
            .iter()
            .any(|known| known == gid)
    }

    pub fn aria2_gid_for_download(&self, id: &str) -> Option<String> {
        self.aria2_gids
            .read()
            .unwrap()
            .iter()
            .find_map(|(gid, mapping)| (mapping.id == id).then(|| gid.clone()))
    }

    async fn begin_aria2_dispatch(&self, id: &str, epoch: u64) {
        self.aria2_dispatch_inflight
            .lock()
            .await
            .entry(id.to_string())
            .or_default()
            .insert(epoch);
    }

    async fn finish_aria2_dispatch(&self, id: &str, epoch: u64) {
        let mut inflight = self.aria2_dispatch_inflight.lock().await;
        let removed = if let Some(epochs) = inflight.get_mut(id) {
            let removed = epochs.remove(&epoch);
            if epochs.is_empty() {
                inflight.remove(id);
            }
            removed
        } else {
            false
        };
        drop(inflight);
        if removed {
            self.aria2_dispatch_notify.notify_waiters();
        }
    }

    pub async fn is_aria2_dispatch_inflight(&self, id: &str) -> bool {
        self.aria2_dispatch_inflight.lock().await.contains_key(id)
    }

    pub async fn wait_for_aria2_dispatch(&self, id: &str) {
        loop {
            let notified = self.aria2_dispatch_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if !self
                .aria2_dispatch_inflight
                .lock()
                .await
                .contains_key(id)
            {
                return;
            }
            if let Some(delay) = self.next_queue_dispatch_hold_delay().await {
                tokio::select! {
                    _ = notified => {}
                    _ = tokio::time::sleep(delay) => {}
                }
            } else {
                notified.await;
            }
        }
    }

    async fn reconcile_aria2_torrent_ownership_for_payload(
        &self,
        id: &str,
        gid: &str,
        payload: &SpawnPayload,
    ) -> Result<(), String> {
        let state = self.app_handle.state::<crate::AppState>();
        let result = crate::rpc_call(
            state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
            &state.aria2_secret,
            "aria2.getFiles",
            serde_json::json!([gid]),
        )
        .await?;
        self.persist_aria2_torrent_ownership(id, payload, result)
    }

    fn persist_aria2_torrent_ownership(
        &self,
        id: &str,
        payload: &SpawnPayload,
        result: serde_json::Value,
    ) -> Result<(), String> {
        let paths = result
            .as_array()
            .into_iter()
            .flatten()
            .filter(|file| file.get("selected").and_then(|value| value.as_str()) != Some("false"))
            .filter_map(|file| file.get("path").and_then(|value| value.as_str()))
            .map(std::path::PathBuf::from)
            .collect::<Vec<_>>();
        if paths.is_empty() {
            return Err("aria2 returned no selected torrent output paths".to_string());
        }
        let destination = crate::resolve_path(&payload.destination, &self.app_handle);
        let canonical_destination = crate::canonicalize_with_missing_components(&destination)
            .ok_or_else(|| "torrent destination could not be canonicalized".to_string())?;
        if paths.iter().any(|path| {
            crate::canonicalize_with_missing_components(path)
                .is_none_or(|path| !crate::platform::path_is_within(&path, &canonical_destination))
        }) {
            return Err("aria2 returned a torrent output path outside its destination".to_string());
        }
        if payload.torrent_path.is_some() {
            let owned: HashSet<_> = crate::download_ownership::owned_paths_for_id(&self.app_handle, id)?
                .iter()
                .map(|path| crate::platform::path_identity(path))
                .collect();
            if paths.iter().any(|path| !owned.contains(&crate::platform::path_identity(path))) {
                return Err("aria2 returned a Torrent file outside its registered outputs".to_string());
            }
            return Ok(());
        }
        let primary = if paths.len() == 1 {
            paths[0].clone()
        } else {
            let canonical_paths = paths
                .iter()
                .filter_map(|path| crate::canonicalize_with_missing_components(path))
                .collect::<Vec<_>>();
            let mut common = canonical_paths
                .first()
                .and_then(|path| path.parent())
                .map(std::path::Path::to_path_buf)
                .ok_or_else(|| "torrent output path has no parent".to_string())?;
            for path in canonical_paths.iter().skip(1) {
                while !crate::platform::path_is_within(path, &common) {
                    let Some(parent) = common.parent() else {
                        return Err("torrent output paths have no common directory".to_string());
                    };
                    if parent == common {
                        return Err("torrent output paths have no common directory".to_string());
                    }
                    common = parent.to_path_buf();
                }
            }
            common
        };
        crate::download_ownership::set_owned_paths_with_primary(
            &self.app_handle,
            id,
            &primary,
            &paths,
        )
    }

    /// Refresh ownership from Aria2's resolved file list before a torrent
    /// lifecycle is forgotten. Magnet metadata is not available when the row
    /// is enqueued, so the user-provided display name is not a safe ownership
    /// path until Aria2 reports the actual files.
    pub async fn reconcile_aria2_torrent_ownership(
        &self,
        id: &str,
        gid: &str,
    ) -> Result<(), String> {
        let payload = self.aria2_payloads.lock().await.get(id).cloned();
        let Some(payload) = payload.filter(|payload| payload.is_torrent) else {
            return Ok(());
        };
        let mapping = self
            .aria2_gid_mapping(gid)
            .filter(|mapping| mapping.id == id)
            .ok_or_else(|| "aria2 torrent ownership has no current gid mapping".to_string())?;
        let state = self.app_handle.state::<crate::AppState>();
        let result = crate::rpc_call(
            state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
            &state.aria2_secret,
            "aria2.getFiles",
            serde_json::json!([gid]),
        )
        .await?;
        if !self.is_current_aria2_gid_mapping(gid, &mapping)
            || !self
                .is_aria2_control_epoch_current(id, mapping.epoch)
                .await
        {
            return Err("aria2 torrent lifecycle changed while resolving output paths".to_string());
        }
        self.persist_aria2_torrent_ownership(id, &payload, result)
    }

    /// Capture the GID ownership token used by the poller. The mapping's
    /// epoch must still be current when an asynchronous status snapshot is
    /// emitted; otherwise a late response from an older GID can be attributed
    /// to a newer lifecycle for the same download id.
    pub fn aria2_gid_mapping(&self, gid: &str) -> Option<Aria2GidMapping> {
        self.aria2_gids.read().unwrap().get(gid).cloned()
    }

    pub fn is_current_aria2_gid_mapping(
        &self,
        gid: &str,
        expected: &Aria2GidMapping,
    ) -> bool {
        self.aria2_gid_mapping(gid).as_ref() == Some(expected)
    }

    /// A direct magnet's metadata parent is not a terminal payload GID. The
    /// parent may report `complete` before Aria2 exposes the followed child,
    /// so imperative pause/resume commands must defer to the same handoff
    /// reconciler as WebSocket and poller events instead of completing or
    /// re-enqueueing the metadata marker.
    pub(crate) async fn aria2_direct_magnet_needs_child_handoff(
        &self,
        id: &str,
        gid: &str,
    ) -> bool {
        let direct_magnet = self
            .aria2_payloads
            .lock()
            .await
            .get(id)
            .is_some_and(is_direct_magnet_payload);
        if !direct_magnet {
            return false;
        }

        let Some(mapping) = self.aria2_gid_mapping(gid) else {
            return false;
        };
        if mapping.id != id || self.aria2_gid_for_download(id).as_deref() != Some(gid) {
            return false;
        }

        !self
            .aria2_magnet_payload_gids
            .lock()
            .await
            .get(id)
            .is_some_and(|payload_mapping| payload_mapping == &mapping)
    }

    pub(crate) fn aria2_gid_mapping_snapshot(&self) -> HashMap<String, Aria2GidMapping> {
        self.aria2_gids.read().unwrap().clone()
    }

    pub fn aria2_gid_mappings(&self) -> Vec<(String, String)> {
        self.aria2_gids
            .read()
            .unwrap()
            .iter()
            .map(|(gid, mapping)| (gid.clone(), mapping.id.clone()))
            .collect()
    }

    /// Recycle an active transfer's connections after the poller observes a
    /// persistent connection-pool collapse or a true zero-progress stall.
    /// The observed epoch must still own the GID before the refresh can act.
    ///
    /// Callers in production must already hold a `ShutdownTerminalGuard`
    /// (`enter_shutdown_terminal_work()` / `shutdown_terminal_barrier.enter()`),
    /// because this method invokes `_unfenced` terminal paths.
    pub async fn refresh_aria2_connections(
        self: &Arc<Self>,
        id: &str,
        gid: &str,
        observed_epoch: u64,
    ) -> Result<(), String> {
        let Some(_handoff_guard) = self.try_begin_aria2_handoff() else {
            return Ok(());
        };
        let _control_guard = self.acquire_aria2_control(id).await;
        if self.aria2_shutdown_requested()
            || self.aria2_gid_for_download(id).as_deref() != Some(gid)
            || !self.is_registered(id).await
            || !self.has_active_permit(id).await
            || self.is_aria2_retry_cancelled(id).await
            || !self.is_aria2_control_epoch_current(id, observed_epoch).await
        {
            return Ok(());
        }

        let payload = self.aria2_payloads.lock().await.get(id).cloned();
        let recreation = if let Some(payload) = payload.as_ref() {
            match self.spawner.recreate_uri(id, gid, payload).await {
                Ok(outcome) => outcome,
                Err(error) => {
                    self.clear_aria2_allocation_for_epoch(id, observed_epoch)
                        .await;
                    return Err(error);
                }
            }
        } else {
            // Older persisted rows may briefly reach recovery before their
            // payload has been rebuilt. Keep the current lifecycle intact and
            // use the non-destructive fallback until the payload is present.
            Aria2RecreateOutcome::Refresh
        };

        if let Aria2RecreateOutcome::NewGid(new_gid) = recreation {
            if new_gid.trim().is_empty() || new_gid == gid {
                self.clear_aria2_allocation_for_epoch(id, observed_epoch)
                    .await;
                return Err(format!(
                    "aria2 connection recovery returned an invalid replacement gid for {gid}"
                ));
            }

            let still_current = self.is_registered(id).await
                && !self.is_aria2_retry_cancelled(id).await
                && self.is_aria2_control_epoch_current(id, observed_epoch).await
                && self.aria2_gid_for_download(id).as_deref() == Some(gid);
            if !still_current {
                self.clear_aria2_allocation_for_epoch(id, observed_epoch)
                    .await;
                self.ignore_aria2_gid(&new_gid).await;
                drop(_control_guard);
                self.remove_stale_aria2_gid(id, &new_gid).await;
                log::info!(
                    "aria2 connection recovery [{}]: replacement gid {} became stale before rebind",
                    id,
                    new_gid
                );
                return Ok(());
            }

            // A replacement GID is a new observable owner even when the
            // control epoch and queue permit remain unchanged. Advance only
            // the owner revision so connection-recovery budget accounting
            // remains scoped to this control epoch.
            self.clear_aria2_allocation_for_epoch(id, observed_epoch)
                .await;
            let buffered_outcome = self.remember_gid(id.to_string(), new_gid.clone()).await;
            if buffered_outcome.is_none() {
                let lifecycle_generation = self
                    .registered_lifecycle_generation(id)
                    .await
                    .unwrap_or_default();
                let owner_revision = self
                    .aria2_gid_mapping(&new_gid)
                    .map(|mapping| mapping.owner_revision)
                    .unwrap_or_default();
                self.emit_aria2_state_with_owner(
                    id,
                    DownloadStatus::Downloading,
                    &new_gid,
                    observed_epoch,
                    lifecycle_generation,
                    owner_revision,
                )
                .await;
            }
            log::info!(
                "aria2 connection recovery [{}]: recreated gid {} from {} while retaining the lifecycle permit",
                id,
                new_gid,
                gid
            );
            drop(_control_guard);
            if let Some(outcome) = buffered_outcome {
                self.handle_aria2_pending_event_unfenced(&new_gid, outcome)
                    .await;
            }
            return Ok(());
        }

        let outcome = match recreation {
            Aria2RecreateOutcome::Complete => Aria2RefreshOutcome::Complete,
            Aria2RecreateOutcome::Refresh => match self.spawner.refresh_uri(gid).await {
                Ok(outcome) => outcome,
                Err(error) => {
                    self.clear_aria2_allocation_for_epoch(id, observed_epoch)
                        .await;
                    return Err(error);
                }
            },
            Aria2RecreateOutcome::Unavailable(error) => {
                self.clear_aria2_allocation_for_epoch(id, observed_epoch)
                    .await;
                let still_current = self.is_registered(id).await
                    && self.has_active_permit(id).await
                    && !self.is_aria2_retry_cancelled(id).await
                    && self.is_aria2_control_epoch_current(id, observed_epoch).await
                    && self.aria2_gid_for_download(id).as_deref() == Some(gid);
                if !still_current {
                    return Ok(());
                }

                let paused_epoch = self.next_aria2_control_epoch(id).await;
                let owner_revision = self.current_aria2_owner_revision(id).await;
                let lifecycle_generation = self
                    .registered_lifecycle_generation(id)
                    .await
                    .unwrap_or_default();
                self.cancel_aria2_retries(id).await;
                self.clear_aria2_retry_state(id).await;
                self.forget_aria2_gid(id).await;
                self.release_registered_id(id).await;
                self.release_permit(id).await;
                use tauri::Emitter;
                let event = DownloadStateEvent::new(id, DownloadStatus::Paused).with_aria2_owner(
                    gid,
                    lifecycle_generation,
                    paused_epoch,
                    owner_revision,
                );
                let _ = self.app_handle.emit("download-state", event);
                log::warn!(
                    "aria2 connection recovery [stage=recovery id={} gid={} result=paused_unavailable error_class={} error_code={}]",
                    id,
                    gid,
                    network_error_class(&error),
                    diagnostic_error_code(&error)
                );
                return Ok(());
            }
            Aria2RecreateOutcome::NewGid(_) => unreachable!("replacement gid handled above"),
        };

        let still_current = self.is_registered(id).await
            && !self.is_aria2_retry_cancelled(id).await
            && self.is_aria2_control_epoch_current(id, observed_epoch).await
            && self.aria2_gid_for_download(id).as_deref() == Some(gid);
        if !still_current {
            log::info!(
                "aria2 connection refresh [{}]: control state changed while refreshing gid {}; leaving the newer action in charge",
                id,
                gid
            );
            return Ok(());
        }

        match outcome {
            Aria2RefreshOutcome::Resumed => {}
            Aria2RefreshOutcome::Paused => {
                let paused_epoch = self.next_aria2_control_epoch(id).await;
                let owner_revision = self.current_aria2_owner_revision(id).await;
                let lifecycle_generation = self
                    .registered_lifecycle_generation(id)
                    .await
                    .unwrap_or_default();
                self.cancel_aria2_retries(id).await;
                self.release_permit(id).await;
                use tauri::Emitter;
                let event = DownloadStateEvent::new(id, DownloadStatus::Paused).with_aria2_owner(
                    gid,
                    lifecycle_generation,
                    paused_epoch,
                    owner_revision,
                );
                let _ = self.app_handle.emit("download-state", event);
                log::warn!(
                    "aria2 connection refresh [{}]: gid {} remained paused; released its queue permit",
                    id,
                    gid
                );
            }
            Aria2RefreshOutcome::Complete => {
                self.apply_completion_locked_unfenced(id, PendingOutcome::Complete)
                    .await;
                log::info!(
                    "aria2 connection refresh [{}]: gid {} completed during recovery",
                    id,
                    gid
                );
            }
        }
        Ok(())
    }

    /// Remove every gid mapping for a download and discard buffered terminal
    /// events for those gids. Returns the most recently encountered gid.
    pub async fn forget_aria2_gid(&self, id: &str) -> Option<String> {
        self.clear_aria2_magnet_handoff(id).await;
        self.aria2_magnet_payload_gids.lock().await.remove(id);
        self.clear_aria2_allocation(id).await;
        let _gid_state = self.aria2_gid_state.lock().await;
        let removed = {
            let mut gids = self.aria2_gids.write().unwrap();
            let removed: Vec<String> = gids
                .iter()
                .filter(|(_, mapping)| mapping.id == id)
                .map(|(gid, _)| gid.clone())
                .collect();
            for gid in &removed {
                gids.remove(gid);
            }
            removed
        };

        if removed.is_empty() {
            return None;
        }

        for gid in &removed {
            self.ignore_aria2_gid_locked(gid).await;
        }

        let mut buffered = self.pending_completion.lock().await;
        for gid in &removed {
            buffered.remove(gid);
            log::info!("aria2 gid transition [{}]: forgot {}", id, gid);
        }
        removed.last().cloned()
    }

    /// Intercept transient `onDownloadError` events: backoff, re-issue
    /// `addUri`, and rotate the gid mapping. Permanent errors and exhausted
    /// strikes fall through to a hard `Failed` state.
    fn handle_aria2_download_error(
        self: &Arc<Self>,
        gid: String,
        error: String,
        progress: Option<DownloadStateProgress>,
        expected: Option<Aria2GidMapping>,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'static>> {
        let this = Arc::clone(self);
        Box::pin(async move {
            this.handle_aria2_download_error_inner(&gid, error, progress, expected.as_ref())
                .await;
        })
    }

    /// Resolve a WebSocket event against the GID map, or buffer it while the
    /// map transition is still in flight. The state lock closes the window in
    /// which an event could be inserted after remember_gid drained it.
    async fn map_or_buffer_aria2_event(
        &self,
        gid: &str,
        outcome: PendingAria2Outcome,
        expected: Option<&Aria2GidMapping>,
    ) -> Option<(Aria2GidMapping, PendingAria2Outcome)> {
        let _gid_state = self.aria2_gid_state.lock().await;
        if self.is_aria2_gid_ignored_locked(gid).await {
            return None;
        }
        let mapping = {
            let gids = self.aria2_gids.read().unwrap();
            gids.get(gid).cloned()
        };
        if let Some(expected) = expected {
            return (mapping.as_ref() == Some(expected)).then(|| (expected.clone(), outcome));
        }
        if let Some(mapping) = mapping {
            return Some((mapping, outcome));
        }
        self.pending_completion
            .lock()
            .await
            .insert(gid.to_string(), (String::new(), outcome));
        None
    }

    async fn handle_aria2_download_error_inner(
        self: &Arc<Self>,
        gid: &str,
        error: String,
        progress: Option<DownloadStateProgress>,
        expected: Option<&Aria2GidMapping>,
    ) {
        let Some((mapping, pending)) = self
            .map_or_buffer_aria2_event(
                gid,
                PendingAria2Outcome {
                    outcome: PendingOutcome::Error(error),
                    progress,
                },
                expected,
            )
            .await
        else {
            return;
        };
        let PendingAria2Outcome {
            outcome: PendingOutcome::Error(error),
            progress,
        } = pending
        else {
            return;
        };

        let _control_guard = self.acquire_aria2_control(&mapping.id).await;
        let current_mapping = {
            let gids = self.aria2_gids.read().unwrap();
            gids.get(gid).cloned()
        };
        if current_mapping
            .as_ref()
            .is_none_or(|current| {
                current.id != mapping.id
                    || current.epoch != mapping.epoch
                    || current.owner_revision != mapping.owner_revision
            })
            || !self
                .is_aria2_control_epoch_current(&mapping.id, mapping.epoch)
                .await
        {
            return;
        }
        let id = mapping.id;
        // The failed GID is no longer allocating. Keep the native phase
        // marker scoped to an actual replacement addUri rather than showing
        // "Allocating files" throughout retry backoff or a failed pause.
        self.clear_aria2_allocation_for_epoch(&id, mapping.epoch)
            .await;
        if self.aria2_retry_cancelled.lock().await.contains(&id) {
            log::info!(
                "aria2 retry cancellation [{}]: ignoring error for gid {} during removal",
                id,
                gid
            );
            return;
        }

        if self.aria2_retrying_gids.lock().await.contains(gid) {
            log::debug!(
                "aria2 retry [{}]: ignoring duplicate error event for retrying gid {}",
                id,
                gid
            );
            return;
        }

        if self.aria2_retry_inflight.lock().await.contains_key(&id) {
            log::debug!(
                "aria2 retry [{}]: ignoring duplicate error event while retry handoff is in flight",
                id
            );
            return;
        }

        let payload = self.aria2_payloads.lock().await.get(&id).cloned();
        if payload.is_none() {
            self.apply_completion_locked_with_progress_unfenced(
                &id,
                PendingOutcome::Error(error),
                progress,
            )
                .await;
            return;
        }
        let mut payload = payload.unwrap();

        let strike = {
            let mut strikes = self.aria2_retry_strikes.lock().await;
            let entry = strikes.entry(id.clone()).or_insert(0);
            *entry
        };

        let route_contract_available = self
            .app_handle
            .try_state::<crate::Aria2DaemonGuard>()
            .is_some_and(|guard| guard.route_contract_available());
        let mut fallback_flags = self
            .aria2_fallback_flags
            .lock()
            .await
            .get(&id)
            .cloned()
            .unwrap_or_default();
        let previous_fallback_flags = fallback_flags.clone();
        let proxy_bypass = crate::network::load_proxy_bypass(&self.app_handle).await;
        let effective_retry_proxy = if payload.is_torrent {
            if crate::network::proxy_bypass_has_wildcard_all(&proxy_bypass) {
                Some("none".to_string())
            } else {
                payload.proxy.clone()
            }
        } else {
            crate::network::apply_proxy_bypass_for_url(
                payload.proxy.clone(),
                &payload.url,
                &proxy_bypass,
            )
        };
        let mut effective_payload = payload.clone();
        effective_payload.proxy = effective_retry_proxy;
        let retry_action = aria2_retry_action_with_fallbacks(
            &effective_payload,
            &error,
            strike,
            route_contract_available,
            &mut fallback_flags,
        );
        let used_deterministic_fallback = retry_action == Aria2RetryAction::ResolverFallback
            || fallback_flags != previous_fallback_flags;
        let requested_connections = self
            .aria2_requested_connections(&id)
            .await
            .unwrap_or(DOWNLOAD_CONNECTIONS_MIN);
        let effective_connections = self
            .aria2_effective_connections(&id, mapping.epoch)
            .await
            .unwrap_or(requested_connections);
        let action = match retry_action {
            Aria2RetryAction::OrdinaryRetry => "ordinary_retry",
            Aria2RetryAction::ResolverFallback => "resolver_fallback",
            Aria2RetryAction::Terminal => "terminal",
        };
        let error_code = aria2_error_code(&error)
            .unwrap_or_else(|| network_error_class(&error).to_string());
        log::warn!(
            "aria2 retry [stage=retry id={} gid={} epoch={} retry_strike={} action={} resolver_mode={} error_class={} error_code={} requested_connections={} effective_connections={}]",
            id,
            gid,
            mapping.epoch,
            strike,
            action,
            aria2_resolver_route_for_log(&payload),
            network_error_class(&error),
            error_code,
            requested_connections,
            effective_connections
        );
        if retry_action == Aria2RetryAction::Terminal {
            self.apply_completion_locked_with_progress_unfenced(
                &id,
                PendingOutcome::Error(error),
                progress,
            )
                .await;
            return;
        }
        self.aria2_fallback_flags
            .lock()
            .await
            .insert(id.clone(), fallback_flags.clone());

        self.aria2_retrying_gids
            .lock()
            .await
            .insert(gid.to_string());
        let retry_epoch = self.current_aria2_control_epoch(&id).await;
        let retry_owner_revision = mapping.owner_revision;
        let retry_lifecycle_generation = self
            .registered_lifecycle_generation(&id)
            .await
            .unwrap_or_default();
        let already_inflight = {
            let mut inflight = self.aria2_retry_inflight.lock().await;
            inflight.insert(id.clone(), retry_epoch).is_some()
        };
        if already_inflight {
            self.aria2_retrying_gids.lock().await.remove(gid);
            return;
        }
        let retry_gid = gid.to_string();

        let reset_incompatible_range_state =
            !payload.is_torrent && (is_aria2_range_mode_error(&error) || is_aria2_416_error(&error));
        let force_single_connection = reset_incompatible_range_state
            || (!payload.is_torrent
                && is_aria2_http_403_error(&error)
                && fallback_flags.http_403_single_conn_fallback_used);
        let halve_connections = !payload.is_torrent
            && !force_single_connection
            && (is_aria2_rate_or_overload_error(&error)
                || is_aria2_http_403_error(&error)
                || (strike > 0 && error.to_ascii_lowercase().contains("connection reset")));
        if force_single_connection || halve_connections {
            let current_connections = payload
                .connections
                .unwrap_or(effective_connections)
                .max(1);
            let next_connections = if force_single_connection {
                1
            } else {
                (current_connections / 2).max(1)
            };
            log::warn!(
                "aria2 adaptive fallback [{}]: stepping down connections {} -> {} on retry ({})",
                id,
                current_connections,
                next_connections,
                diagnostic_error_code(&error)
            );
            payload.connections = Some(next_connections);
            // Only discard partial files and .aria2 state when the server
            // explicitly rejected range resumption (range-mode / HTTP 416).
            // Never wipe partial downloads on HTTP 403 connection step-down.
            if reset_incompatible_range_state {
                if let Err(cleanup_error) = remove_incompatible_aria2_range_state(self, &id).await {
                    log::warn!(
                        "aria2 range mode [{}]: failed to remove incompatible partial state: {}",
                        id,
                        cleanup_error
                    );
                } else if let Some(database) = self.app_handle.try_state::<crate::db::DbState>() {
                    if let Ok(mut connection) = database.lock() {
                        let _ = crate::db::mutate_download(
                            &mut connection,
                            &id,
                            database.is_portable(),
                            |object| {
                                if object.get("status").and_then(serde_json::Value::as_str)
                                    != Some("completed")
                                {
                                    object.remove("fraction");
                                    object.remove("downloadedBytes");
                                }
                                Ok(())
                            },
                        );
                    }
                }
            }
            self.aria2_payloads
                .lock()
                .await
                .insert(id.clone(), payload.clone());
        }

        let this = Arc::clone(self);
        let id_for_task = id.clone();
        let error_for_emit = error.clone();
        let progress_for_retry = progress.clone();
        let is_resolver_fallback = retry_action == Aria2RetryAction::ResolverFallback;
        tauri::async_runtime::spawn(async move {
            let retry_cancel = async {
                loop {
                    if this.is_aria2_retry_cancelled(&id_for_task).await {
                        break;
                    }
                    let notified = this.aria2_retry_cancel_notify.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    if this.is_aria2_retry_cancelled(&id_for_task).await {
                        break;
                    }
                    notified.await;
                }
            };
            let outcome = backoff_and_emit(strike, error_for_emit, retry_cancel, |reason| {
                use tauri::Emitter;
                let event = if is_resolver_fallback {
                    DownloadStateEvent::retrying_with_resolver_fallback(&id_for_task, reason)
                } else {
                    DownloadStateEvent::retrying(&id_for_task, reason)
                }
                .with_aria2_owner(
                    &retry_gid,
                    retry_lifecycle_generation,
                    retry_epoch,
                    retry_owner_revision,
                );
                let _ = this.app_handle.emit("download-state", event);
            })
            .await;

            if outcome == BackoffOutcome::Aborted {
                this.finish_aria2_retry(&id_for_task, &retry_gid, retry_epoch)
                    .await;
                return;
            }

            let Some(_handoff_guard) = this.wait_for_aria2_handoff().await else {
                this.finish_aria2_retry(&id_for_task, &retry_gid, retry_epoch)
                    .await;
                return;
            };

            let Ok(_terminal_work) = this.enter_shutdown_terminal_work().await else {
                this.finish_aria2_retry(&id_for_task, &retry_gid, retry_epoch)
                    .await;
                return;
            };

            // Serialize the payload snapshot and addUri with live speed
            // changes. Without this guard, a speed update could change the
            // old GID and payload just before this worker re-added a new GID
            // from a stale clone, silently losing the user's limit.
            let control_guard = this.acquire_aria2_control(&id_for_task).await;
            let stale_before_add = !this.active_permits.lock().await.contains_key(&id_for_task)
                || this.is_aria2_retry_cancelled(&id_for_task).await
                || !this
                    .is_aria2_control_epoch_current(&id_for_task, retry_epoch)
                    .await
                || !this.is_registered(&id_for_task).await
                || this.aria2_gid_for_download(&id_for_task).as_deref() != Some(retry_gid.as_str());
            let current_payload = this.aria2_payloads.lock().await.get(&id_for_task).cloned();
            let Some(current_payload) = current_payload else {
                drop(control_guard);
                this.finish_aria2_retry(&id_for_task, &retry_gid, retry_epoch)
                    .await;
                return;
            };
            if stale_before_add {
                drop(control_guard);
                this.finish_aria2_retry(&id_for_task, &retry_gid, retry_epoch)
                    .await;
                return;
            }

            let lifecycle_generation = this
                .registered_lifecycle_generation(&id_for_task)
                .await
                .unwrap_or_default();
            this.begin_aria2_allocation(
                &id_for_task,
                retry_epoch,
                lifecycle_generation,
                &current_payload,
            )
            .await;
            let recovery_epoch_before = this.aria2_recovery_epoch();
            match this
                .spawner
                .add_uri(&id_for_task, &current_payload)
                .await
            {
                Ok(new_gid) => {
                    let stale = this.is_aria2_retry_cancelled(&id_for_task).await
                        || !this
                            .is_aria2_control_epoch_current(&id_for_task, retry_epoch)
                            .await
                        || !this.is_registered(&id_for_task).await
                        || this.aria2_gid_for_download(&id_for_task).as_deref()
                            != Some(retry_gid.as_str());
                    if stale {
                        this.clear_aria2_allocation_for_epoch(&id_for_task, retry_epoch)
                            .await;
                        drop(control_guard);
                        if let Err(error) = this.spawner.remove_uri(&new_gid).await {
                            log::error!(
                                "aria2 retry cancellation [stage=cleanup id={} gid={} result=failed error_class={} error_code={}]",
                                id_for_task,
                                new_gid,
                                network_error_class(&error),
                                diagnostic_error_code(&error)
                            );
                        } else {
                            log::info!(
                                "aria2 retry cancellation [{}]: removed stale gid {}",
                                id_for_task,
                                new_gid
                            );
                        }
                        this.finish_aria2_retry(&id_for_task, &retry_gid, retry_epoch)
                            .await;
                        return;
                    }
                    if !used_deterministic_fallback {
                        this.aria2_retry_strikes
                            .lock()
                            .await
                            .insert(id_for_task.clone(), strike + 1);
                    }
                    let new_gid_for_event = new_gid.clone();
                    let buffered_outcome = this.remember_gid(id_for_task.clone(), new_gid).await;
                    let owner_revision = this
                        .aria2_gid_mapping(&new_gid_for_event)
                        .map(|mapping| mapping.owner_revision)
                        .unwrap_or_default();
                    // Install the replacement GID before exposing the
                    // Downloading state. If Aria2 completed or failed the
                    // replacement before the mapping was installed, apply
                    // that buffered terminal outcome directly and never
                    // publish a stale transient state.
                    if buffered_outcome.is_none() {
                        this.emit_aria2_state_with_owner(
                            &id_for_task,
                            DownloadStatus::Downloading,
                            &new_gid_for_event,
                            retry_epoch,
                            lifecycle_generation,
                            owner_revision,
                        )
                        .await;
                    }
                    // The old gid remains marked as retrying until the new
                    // mapping is installed, so a duplicate old event is
                    // ignored while a genuine new-gid event is accepted.
                    this.release_aria2_retry_inflight(&id_for_task, retry_epoch)
                        .await;
                    this.aria2_retrying_gids.lock().await.remove(&retry_gid);
                    drop(control_guard);
                    if let Some(outcome) = buffered_outcome {
                        this.handle_aria2_pending_event_unfenced(&new_gid_for_event, outcome)
                            .await;
                    }
                }
                Err(retry_error) => {
                    this.clear_aria2_allocation_for_epoch(&id_for_task, retry_epoch)
                        .await;
                    let stale = this.is_aria2_retry_cancelled(&id_for_task).await
                        || !this
                            .is_aria2_control_epoch_current(&id_for_task, retry_epoch)
                            .await;
                    if !stale {
                        let permanent_startup_error = this
                            .app_handle
                            .try_state::<crate::Aria2DaemonGuard>()
                            .and_then(|guard| {
                                let (message, permanent) = guard.startup_failure_snapshot();
                                permanent.then(|| {
                                    message
                                        .as_deref()
                                        .map(|detail| {
                                            format!(
                                                "aria2 failed to start: {}",
                                                crate::redact_sensitive_text(detail)
                                            )
                                        })
                                        .unwrap_or_else(|| "aria2 failed to start".to_string())
                                })
                            });
                        let mut permanent_startup_failure =
                            is_aria2_permanent_startup_failure(&retry_error)
                                || permanent_startup_error.is_some();
                        let daemon_unavailable = !permanent_startup_failure
                            && is_aria2_daemon_recovery_required(&retry_error);
                        if daemon_unavailable
                            && this.try_hold_aria2_dispatch_for_recovery(recovery_epoch_before)
                                == Aria2RecoveryHoldOutcome::PermanentStartupFailure
                        {
                            permanent_startup_failure = true;
                        }
                        if permanent_startup_failure {
                            let terminal_error = if !is_aria2_permanent_startup_failure(&retry_error)
                            {
                                permanent_startup_error.unwrap_or(retry_error)
                            } else {
                                retry_error
                            };
                            this.apply_completion_locked_with_progress_unfenced(
                                &id_for_task,
                                PendingOutcome::Error(terminal_error),
                                progress_for_retry,
                            )
                            .await;
                        } else if daemon_unavailable {
                            // Do not burn a retry strike while the Aria2 daemon
                            // itself is recovering; wait until recovery releases
                            // the hold (or this lifecycle is cancelled/shutting down)
                            // and then re-enter the retry handler against the same
                            // observed GID mapping.
                            let expected_mapping = this.aria2_gid_mapping(&retry_gid);
                            drop(control_guard);
                            this.finish_aria2_retry(&id_for_task, &retry_gid, retry_epoch)
                                .await;
                            loop {
                                let notified = this.notify.notified();
                                if !this.aria2_dispatch_held()
                                    || this.aria2_shutdown_requested()
                                    || this.is_aria2_retry_cancelled(&id_for_task).await
                                    || !this
                                        .is_aria2_control_epoch_current(&id_for_task, retry_epoch)
                                        .await
                                {
                                    break;
                                }
                                notified.await;
                            }
                            if !this.aria2_shutdown_requested()
                                && !this.is_aria2_retry_cancelled(&id_for_task).await
                                && this
                                    .is_aria2_control_epoch_current(&id_for_task, retry_epoch)
                                    .await
                            {
                                if let Some(mapping) = expected_mapping {
                                    this.handle_observed_aria2_event_under_terminal_lease(
                                        &retry_gid,
                                        &mapping,
                                        PendingOutcome::Error(retry_error),
                                        progress_for_retry,
                                    )
                                    .await;
                                }
                            }
                            return;
                        } else {
                            let route_contract_available = this
                                .app_handle
                                .try_state::<crate::Aria2DaemonGuard>()
                                .is_some_and(|guard| guard.route_contract_available());
                            let mut probe_flags = this
                                .aria2_fallback_flags
                                .lock()
                                .await
                                .get(&id_for_task)
                                .cloned()
                                .unwrap_or_default();
                            let next_action = aria2_retry_action_with_fallbacks(
                                &current_payload,
                                &retry_error,
                                strike + 1,
                                route_contract_available,
                                &mut probe_flags,
                            );
                            if next_action != Aria2RetryAction::Terminal {
                                this.aria2_retry_strikes
                                    .lock()
                                    .await
                                    .insert(id_for_task.clone(), strike + 1);
                                let expected_mapping = this.aria2_gid_mapping(&retry_gid);
                                drop(control_guard);
                                this.finish_aria2_retry(&id_for_task, &retry_gid, retry_epoch)
                                    .await;
                                if let Some(mapping) = expected_mapping {
                                    this.handle_observed_aria2_event_under_terminal_lease(
                                        &retry_gid,
                                        &mapping,
                                        PendingOutcome::Error(retry_error),
                                        progress_for_retry,
                                    )
                                    .await;
                                }
                                return;
                            }
                            this.apply_completion_locked_with_progress_unfenced(
                                &id_for_task,
                                PendingOutcome::Error(retry_error),
                                progress_for_retry,
                            )
                            .await;
                        }
                    }
                    drop(control_guard);
                    this.finish_aria2_retry(&id_for_task, &retry_gid, retry_epoch)
                        .await;
                }
            }
        });
    }

    /// Entry point for the aria2 WS poller. Resolves gid -> id; if not yet
    /// stored, buffers the outcome for reconciliation by remember_gid.
    pub async fn handle_aria2_event(self: &Arc<Self>, gid: &str, outcome: PendingOutcome) {
        self.handle_aria2_pending_event(gid, PendingAria2Outcome::new(outcome))
            .await;
    }

    pub(crate) async fn handle_aria2_event_with_progress_under_terminal_lease(
        self: &Arc<Self>,
        gid: &str,
        outcome: PendingOutcome,
        progress: Option<DownloadStateProgress>,
    ) {
        self.handle_aria2_pending_event_unfenced(
            gid,
            PendingAria2Outcome { outcome, progress },
        )
        .await;
    }

    pub(crate) async fn handle_observed_aria2_event_under_terminal_lease(
        self: &Arc<Self>,
        gid: &str,
        mapping: &Aria2GidMapping,
        outcome: PendingOutcome,
        progress: Option<DownloadStateProgress>,
    ) {
        self.apply_observed_aria2_event(
            gid,
            PendingAria2Outcome { outcome, progress },
            Some(mapping),
        )
        .await;
    }

    async fn handle_aria2_pending_event(
        self: &Arc<Self>,
        gid: &str,
        pending: PendingAria2Outcome,
    ) {
        let terminal_barrier = self
            .app_handle
            .try_state::<crate::AppState>()
            .map(|state| Arc::clone(&state.shutdown_terminal_barrier));
        if let Some(terminal_barrier) = terminal_barrier {
            let Some(_terminal_work) = terminal_barrier.enter().await else {
                return;
            };
            self.handle_aria2_pending_event_unfenced(gid, pending).await;
            return;
        }
        self.handle_aria2_pending_event_unfenced(gid, pending).await;
    }

    async fn handle_aria2_pending_event_unfenced(
        self: &Arc<Self>,
        gid: &str,
        pending: PendingAria2Outcome,
    ) {
        self.apply_observed_aria2_event(gid, pending, None).await;
    }

    async fn apply_observed_aria2_event(
        self: &Arc<Self>,
        gid: &str,
        pending: PendingAria2Outcome,
        expected: Option<&Aria2GidMapping>,
    ) {
        let PendingAria2Outcome { outcome, progress } = pending;
        if let PendingOutcome::Error(error) = outcome {
            self.handle_aria2_download_error(gid.to_string(), error, progress, expected.cloned())
                .await;
            return;
        }
        let Some((mapping, pending)) = self
            .map_or_buffer_aria2_event(
                gid,
                PendingAria2Outcome { outcome, progress },
                expected,
            )
            .await
        else {
            return;
        };
        let PendingAria2Outcome { outcome, progress } = pending;

        let _control_guard = self.acquire_aria2_control(&mapping.id).await;
        if self.aria2_retrying_gids.lock().await.contains(gid) {
            return;
        }
        let current_mapping = {
            let gids = self.aria2_gids.read().unwrap();
            gids.get(gid).cloned()
        };
        if current_mapping
            .as_ref()
            .is_none_or(|current| {
                current.id != mapping.id
                    || current.epoch != mapping.epoch
                    || current.owner_revision != mapping.owner_revision
            })
            || !self
                .is_aria2_control_epoch_current(&mapping.id, mapping.epoch)
                .await
        {
            return;
        }

        if matches!(&outcome, PendingOutcome::Complete) {
            match self
                .reconcile_aria2_magnet_parent_completion(&mapping.id, gid, &mapping)
                .await
            {
                Aria2MagnetCompletionDisposition::NotMetadataParent => {}
                Aria2MagnetCompletionDisposition::Deferred => {
                    // A metadata parent is not the user's payload. Keep the
                    // current permit and mapping alive until the next
                    // poll/reconnect observation exposes the child GID.
                    if let Some(lifecycle_generation) = self
                        .registered_lifecycle_generation(&mapping.id)
                        .await
                    {
                        self.emit_aria2_state_with_owner(
                            &mapping.id,
                            DownloadStatus::Downloading,
                            gid,
                            mapping.epoch,
                            lifecycle_generation,
                            mapping.owner_revision,
                        )
                        .await;
                    }
                    return;
                }
                Aria2MagnetCompletionDisposition::Failed(error) => {
                    self.apply_completion_locked_with_progress_unfenced(
                        &mapping.id,
                        PendingOutcome::Error(error),
                        progress,
                    )
                    .await;
                    return;
                }
                Aria2MagnetCompletionDisposition::Adopted(child) => {
                    let id = mapping.id.clone();
                    let expected_child_epoch =
                        self.aria2_gid_mapping(&child.gid).map(|m| m.epoch);
                    drop(_control_guard);
                    // Parent-result cleanup is best effort and may consume
                    // several bounded RPC attempts. Do it after releasing
                    // the per-download control lock so a stale daemon result
                    // cannot block pause, resume, or removal of the adopted
                    // payload lifecycle.
                    self.remove_aria2_magnet_parent_result(gid).await;
                    if let Some(pending) = child.pending {
                    Box::pin(self.handle_aria2_pending_event_unfenced(&child.gid, pending)).await;
                    } else {
                        match child.status.as_str() {
                            "complete" => {
                                Box::pin(self.handle_aria2_pending_event_unfenced(
                                    &child.gid,
                                    PendingAria2Outcome::new(PendingOutcome::Complete),
                                ))
                                    .await;
                            }
                            "error" | "removed" => {
                                Box::pin(self.handle_aria2_pending_event_unfenced(
                                    &child.gid,
                                    PendingAria2Outcome::new(PendingOutcome::Error(
                                        child.error.unwrap_or_else(|| {
                                            "aria2 magnet payload child ended unexpectedly".to_string()
                                        }),
                                    )),
                                ))
                                .await;
                            }
                            "paused" => {
                                let _control_guard = self.acquire_aria2_control(&id).await;
                                let still_current = expected_child_epoch.is_some_and(|expected_epoch| {
                                    self.aria2_gid_mapping(&child.gid).is_some_and(|m| {
                                        m.id == id && m.epoch == expected_epoch
                                    })
                                }) && self.is_registered(&id).await;
                                if !still_current {
                                    return;
                                }
                                // The child may have been paused by Aria2
                                // while the metadata-parent event was in
                                // flight. Mirror the normal pause boundary so
                                // this handoff cannot strand a queue permit.
                                self.clear_aria2_allocation(&id).await;
                                let paused_epoch = self.next_aria2_control_epoch(&id).await;
                                let owner_revision = self.current_aria2_owner_revision(&id).await;
                                let lifecycle_generation = self
                                    .registered_lifecycle_generation(&id)
                                    .await
                                    .unwrap_or_default();
                                self.cancel_aria2_retries(&id).await;
                                self.release_seed_tracking(&id);
                                self.release_permit(&id).await;
                                use tauri::Emitter;
                                let event = DownloadStateEvent::new(&id, DownloadStatus::Paused)
                                    .with_aria2_owner(
                                        &child.gid,
                                        lifecycle_generation,
                                        paused_epoch,
                                        owner_revision,
                                    );
                                let _ = self.app_handle.emit("download-state", event);
                            }
                            "active" | "waiting" => {
                                if let Some(mapping) = self.aria2_gid_mapping(&child.gid) {
                                    if let Some(lifecycle_generation) = self
                                        .registered_lifecycle_generation(&id)
                                        .await
                                    {
                                        self.emit_aria2_state_with_owner(
                                            &id,
                                            DownloadStatus::Downloading,
                                            &child.gid,
                                            mapping.epoch,
                                            lifecycle_generation,
                                            mapping.owner_revision,
                                        )
                                        .await;
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    return;
                }
            }
        }
        self.apply_completion_locked_with_progress_unfenced(&mapping.id, outcome, progress)
            .await;
    }

    /// Reorder a pending task up or down. Returns the new pending order.
    /// No-op at boundaries. Does not emit (membership unchanged); the caller
    /// (Tauri command) returns the order to the frontend.
    pub async fn move_in_queue(
        &self,
        id: &str,
        queue_id: &str,
        direction: QueueDirection,
    ) -> Vec<String> {
        self.move_many_in_queue(&[id.to_string()], queue_id, direction)
            .await
    }

    /// Atomically move a selected block of pending tasks up or down. The
    /// frontend uses the same block semantics for multi-selection, so keeping
    /// the operation under one pending-list lock prevents partial RPC moves
    /// from leaving the backend in a different order than the UI.
    pub async fn move_many_in_queue(
        &self,
        ids: &[String],
        queue_id: &str,
        direction: QueueDirection,
    ) -> Vec<String> {
        let _admission_gate = self.admission_gate.lock().await;
        let mut pending = self.pending.lock().await;
        let queue_positions = pending
            .iter()
            .enumerate()
            .filter_map(|(index, task)| (task.queue_id == queue_id).then_some(index))
            .collect::<Vec<_>>();
        let selected_positions = queue_positions
            .iter()
            .enumerate()
            .filter_map(|(position, index)| ids.iter().any(|id| id == &pending[*index].id).then_some(position))
            .collect::<Vec<_>>();
        let mut refreshed_queue_order = None;

        if !selected_positions.is_empty() {
            let queue_tasks = queue_positions
                .iter()
                .map(|index| pending[*index].clone())
                .collect::<Vec<_>>();
            let selected_ids = ids.iter().collect::<HashSet<_>>();
            let unselected_tasks = queue_tasks
                .iter()
                .filter(|task| !selected_ids.contains(&task.id))
                .cloned()
                .collect::<Vec<_>>();

            let first_selected = *selected_positions.first().unwrap();
            let insert_index = match direction {
                QueueDirection::Up => first_selected.saturating_sub(1),
                // Move the selected block one slot after its current
                // insertion point among unselected tasks. Using the last
                // selected index and selected count collapses sparse
                // selections too far toward the end.
                QueueDirection::Down => first_selected
                    .saturating_add(1)
                    .min(unselected_tasks.len()),
            };
            let reordered = reorder_selected_queue_tasks(&queue_tasks, ids, insert_index)
                .expect("selected queue tasks were present");

            for (queue_index, pending_index) in queue_positions.iter().enumerate() {
                pending[*pending_index] = reordered[queue_index].clone();
            }
            refreshed_queue_order = Some(reordered);
        }
        let result = pending
            .iter()
            .filter(|task| task.queue_id == queue_id)
            .map(|task| task.id.clone())
            .collect();
        drop(pending);
        if let Some(reordered) = refreshed_queue_order {
            self.refresh_pending_order_ordinals(queue_id, &reordered).await;
        }
        result
    }

    /// Atomically place a selected block at an insertion index among the
    /// unselected tasks in one queue. This is the drag/drop counterpart to
    /// move_many_in_queue; the index is clamped at the backend boundary so a
    /// stale pointer position cannot create an invalid queue state.
    pub async fn move_many_in_queue_to(
        &self,
        ids: &[String],
        queue_id: &str,
        target_index: usize,
    ) -> Vec<String> {
        let _admission_gate = self.admission_gate.lock().await;
        let mut pending = self.pending.lock().await;
        let queue_positions = pending
            .iter()
            .enumerate()
            .filter_map(|(index, task)| (task.queue_id == queue_id).then_some(index))
            .collect::<Vec<_>>();
        let queue_tasks = queue_positions
            .iter()
            .map(|index| pending[*index].clone())
            .collect::<Vec<_>>();

        let reordered = reorder_selected_queue_tasks_in_order(&queue_tasks, ids, target_index);
        if let Some(reordered) = reordered.as_ref() {
            for (queue_index, pending_index) in queue_positions.iter().enumerate() {
                pending[*pending_index] = reordered[queue_index].clone();
            }
        }

        let result = pending
            .iter()
            .filter(|task| task.queue_id == queue_id)
            .map(|task| task.id.clone())
            .collect();
        drop(pending);
        if let Some(reordered) = reordered {
            self.refresh_pending_order_ordinals(queue_id, &reordered).await;
        }
        result
    }

    /// Remove a task from pending if present (used by remove_download).
    /// Does NOT release a permit (the caller handles active permits via
    /// release_permit if the task was already dispatched).
    pub async fn remove_from_pending(&self, id: &str) -> bool {
        let _admission_gate = self.admission_gate.lock().await;
        let mut pending = self.pending.lock().await;
        let before = pending.len();
        let removed_keys = pending
            .iter()
            .filter(|task| task.id == id)
            .map(|task| (task.id.clone(), task.lifecycle_generation))
            .collect::<Vec<_>>();
        pending.retain(|t| t.id != id);
        let removed = pending.len() < before;
        drop(pending);
        self.aria2_pending_resume_waiters
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|(download_id, _), _| download_id != id);
        for (id, generation) in removed_keys {
            self.forget_pending_order_ordinal(&id, generation).await;
        }
        if removed {
            self.notify.notify_waiters();
        }
        removed
    }

    pub async fn remove_from_pending_for_generation(&self, id: &str, generation: u64) -> bool {
        let _admission_gate = self.admission_gate.lock().await;
        let mut pending = self.pending.lock().await;
        let before = pending.len();
        let removed_resume_epochs = pending
            .iter()
            .filter_map(|task| match task.kind {
                TaskKind::Aria2Resume { control_epoch }
                    if task.id == id && task.lifecycle_generation == generation =>
                {
                    Some(control_epoch)
                }
                _ => None,
            })
            .collect::<Vec<_>>();
        let removed = pending.iter().any(|task| {
            task.id == id && task.lifecycle_generation == generation
        });
        pending.retain(|task| !(task.id == id && task.lifecycle_generation == generation));
        let removed = removed && pending.len() < before;
        drop(pending);
        if !removed_resume_epochs.is_empty() {
            let mut waiters = self
                .aria2_pending_resume_waiters
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            for control_epoch in removed_resume_epochs {
                waiters.remove(&(id.to_string(), control_epoch));
            }
        }
        if removed {
            self.forget_pending_order_ordinal(id, generation).await;
            self.notify.notify_one();
        }
        removed
    }
}

fn automatic_retry_limit(max_tries: Option<i32>) -> usize {
    max_tries.unwrap_or(MAX_RETRIES as i32).max(0) as usize
}

fn torrent_seeding_requested(payload: &SpawnPayload) -> bool {
    payload.is_torrent
        && (payload
            .torrent_seed_time
            .is_some_and(|minutes| minutes.is_finite() && minutes > 0.0)
            || payload
                .torrent_seed_ratio
                .is_some_and(|ratio| ratio.is_finite() && ratio >= 0.0))
}

fn aria2_attempt_limit(max_tries: Option<i32>, effective_connections: i32) -> u32 {
    // Firelink owns the outer retry budget for single-connection transfers and
    // when retries are explicitly disabled (max_tries == 0). For multi-connection
    // transfers, allow a bounded per-connection retry budget so transient
    // socket glitches or TOO_SLOW_DOWNLOAD_SPEED recycles on one connection slot
    // reconnect cleanly instead of blacklisting the URI and permanently losing
    // that connection slot while sibling connections stay healthy.
    if automatic_retry_limit(max_tries) == 0 || effective_connections <= 1 {
        1
    } else {
        8
    }
}

fn is_retryable_aria2_error(error: &str) -> bool {
    is_transient_network_error(error) || is_aria2_range_mode_error(error)
}

fn is_aria2_not_found_error(error: &str) -> bool {
    matches!(aria2_error_code(error).as_deref(), Some("3" | "4"))
}

fn is_aria2_low_speed_error(error: &str) -> bool {
    aria2_error_code(error).as_deref() == Some("5")
}

fn is_aria2_ftp_protocol_error(error: &str) -> bool {
    aria2_error_code(error).as_deref() == Some("21")
}

fn is_retryable_aria2_error_for_payload(payload: &SpawnPayload, error: &str) -> bool {
    is_retryable_aria2_error(error)
        || (!payload.is_torrent
            && payload.retry_not_found_errors
            && is_aria2_not_found_error(error))
        || (!payload.is_torrent
            && payload.minimum_normal_download_speed_kib > 0
            && is_aria2_low_speed_error(error))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Aria2RetryAction {
    OrdinaryRetry,
    ResolverFallback,
    Terminal,
}

fn is_aria2_http_403_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("errorcode=22") && lower.contains("403")
        || lower.contains("status=403")
        || lower.contains("http/1.1 403")
        || lower.contains("http/2 403")
        || lower.contains("http 403")
        || lower.contains("http error 403")
}

fn is_aria2_416_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("status=416")
        || lower.contains("http/1.1 416")
        || lower.contains("http error 416")
        || lower.contains("range not satisfiable")
}

fn is_aria2_rate_or_overload_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("status=429")
        || lower.contains("status=503")
        || lower.contains("429 too many requests")
        || lower.contains("503 service unavailable")
}

fn is_aria2_ipv6_unreachable_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("network is unreachable")
        || lower.contains("network unreachable")
        || lower.contains("no route to host")
        || lower.contains("host unreachable")
        || lower.contains("host is unreachable")
        || lower.contains("cannot assign requested address")
        || lower.contains("wsaenetunreach")
        || lower.contains("wsaehostunreach")
        || lower.contains("error 10051")
        || lower.contains("error 10065")
}

fn aria2_retry_action_with_fallbacks(
    payload: &SpawnPayload,
    error: &str,
    strike: usize,
    route_contract_available: bool,
    flags: &mut Aria2FallbackFlags,
) -> Aria2RetryAction {
    // Deterministic one-shot protocol/route fallbacks change the transfer
    // strategy rather than blindly retrying, so allow them on the first
    // failure even when the user set maxAutomaticRetries = 0.
    if route_contract_available
        && !flags.resolver_fallback
        && crate::network::NetworkRoute::from_proxy(payload.proxy.as_deref()).allows_direct_fallback()
        && crate::retry::is_aria2_name_resolution_error(error)
    {
        flags.resolver_fallback = true;
        return Aria2RetryAction::ResolverFallback;
    }

    if !flags.disable_ipv6_fallback && is_aria2_ipv6_unreachable_error(error) {
        flags.disable_ipv6_fallback = true;
        return Aria2RetryAction::OrdinaryRetry;
    }

    if !payload.is_torrent
        && !flags.ftp_pasv_fallback
        && payload.url.trim().to_ascii_lowercase().starts_with("ftp://")
        && is_aria2_ftp_protocol_error(error)
    {
        flags.ftp_pasv_fallback = true;
        return Aria2RetryAction::OrdinaryRetry;
    }

    if !payload.is_torrent && is_aria2_http_403_error(error) {
        if !flags.http_403_fallback_used {
            let explicit_agent = payload.user_agent.as_deref().is_some_and(|ua| !ua.trim().is_empty())
                || payload.headers.as_deref().is_some_and(|headers| headers.lines().any(|line| {
                    line.split_once(':').is_some_and(|(name, _)| name.trim().eq_ignore_ascii_case("user-agent"))
                }));
            if explicit_agent && payload.connections.unwrap_or(1) <= 1 {
                return Aria2RetryAction::Terminal;
            }
            flags.http_403_fallback_used = true;
            flags.browser_ua_fallback = !explicit_agent;
            return Aria2RetryAction::OrdinaryRetry;
        }
        // If halving connections on the first 403 still exceeded the server's
        // per-IP concurrency limit (e.g. 16 -> 8 on a server capping at 1-2),
        // step all the way down to a single connection before giving up.
        if !flags.http_403_single_conn_fallback_used && payload.connections.unwrap_or(1) > 1 {
            flags.http_403_single_conn_fallback_used = true;
            return Aria2RetryAction::OrdinaryRetry;
        }
    }

    if !payload.is_torrent
        && !flags.range_fallback_used
        && (is_aria2_416_error(error)
            || (is_aria2_range_mode_error(error) && payload.connections.unwrap_or(1) > 1))
    {
        flags.range_fallback_used = true;
        return Aria2RetryAction::OrdinaryRetry;
    }

    let limit = automatic_retry_limit(payload.max_tries);
    if strike >= limit {
        return Aria2RetryAction::Terminal;
    }

    if is_aria2_416_error(error) {
        return Aria2RetryAction::OrdinaryRetry;
    }

    if is_retryable_aria2_error_for_payload(payload, error) {
        Aria2RetryAction::OrdinaryRetry
    } else {
        Aria2RetryAction::Terminal
    }
}

#[cfg(test)]
fn aria2_retry_action(payload: &SpawnPayload, error: &str, strike: usize) -> Aria2RetryAction {
    let mut flags = Aria2FallbackFlags::default();
    aria2_retry_action_with_fallbacks(payload, error, strike, false, &mut flags)
}

fn is_aria2_rpc_unavailable(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    is_transient_network_error(error)
        || lower.contains("aria2 daemon is not ready")
        || lower.contains("aria2 did not become ready")
        || lower.contains("connection refused")
        || lower.contains("failed to connect")
        || lower.contains("error trying to connect")
        || lower.contains("connection closed")
        || lower.contains("connection reset")
}

fn is_aria2_permanent_startup_failure(error: &str) -> bool {
    error
        .to_ascii_lowercase()
        .starts_with("aria2 failed to start:")
}

fn is_aria2_daemon_recovery_required(error: &str) -> bool {
    if is_aria2_permanent_startup_failure(error) {
        return false;
    }
    let lower = error.to_ascii_lowercase();
    lower.contains("aria2 daemon unavailable")
        || lower.contains("aria2 daemon is not ready")
        || lower.contains("aria2 daemon did not become ready")
        || lower.contains("aria2 did not become ready")
}

fn aria2_startup_failure_for_port(
    port: u16,
    startup_error: Option<&str>,
    permanent_failure: bool,
) -> Option<String> {
    if port != 0 {
        return None;
    }
    startup_error.map(|error| {
        let redacted = crate::redact_sensitive_text(error);
        if permanent_failure {
            format!("aria2 failed to start: {redacted}")
        } else {
            format!("aria2 daemon unavailable: {redacted}")
        }
    })
}

fn is_aria2_range_mode_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("invalid range header")
        || lower.contains("aria2 error code 8")
        || lower.contains("errorcode=8")
}

async fn remove_incompatible_aria2_range_state<R: tauri::Runtime>(
    manager: &QueueManager<R>,
    id: &str,
) -> Result<(), String> {
    let Some(primary_path) =
        crate::download_ownership::primary_path_for_id(&manager.app_handle, id)?
    else {
        return Ok(());
    };

    crate::remove_download_assets(&primary_path, &manager.app_handle).await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BoundedRangeSupport {
    Supported,
    Unsupported,
    Unknown,
}

impl BoundedRangeSupport {
    fn as_str(self) -> &'static str {
        match self {
            Self::Supported => "supported",
            Self::Unsupported => "unsupported",
            Self::Unknown => "unknown",
        }
    }
}

fn effective_connections_for_range_support(
    requested: i32,
    range_support: BoundedRangeSupport,
) -> i32 {
    if requested > 1 && range_support == BoundedRangeSupport::Unsupported {
        1
    } else {
        requested
    }
}

struct HttpTransferProbe {
    final_uri: String,
    range_support: BoundedRangeSupport,
    credentials_allowed: bool,
    redirect_count: usize,
    successful_response: bool,
    total_bytes: Option<u64>,
}

struct PreparedNormalTransfer {
    uris: Vec<String>,
    requested_connections: i32,
    effective_connections: i32,
    credentials_allowed: bool,
    expected_total_bytes: Option<u64>,
}

fn payload_has_credential_material(payload: &SpawnPayload) -> bool {
    let inline_url_credentials = crate::collect_download_uris(&payload.url, payload.mirrors.as_deref())
        .into_iter()
        .any(|uri| {
            reqwest::Url::parse(&uri)
                .ok()
                .is_some_and(|parsed| !parsed.username().is_empty() || parsed.password().is_some())
        });
    if inline_url_credentials {
        return true;
    }

    if payload
        .username
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
        || payload
            .password
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
        || payload
            .cookies
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
    {
        return true;
    }

    payload
        .headers
        .as_deref()
        .into_iter()
        .flat_map(str::lines)
        .filter_map(|line| {
            line.split_once(':')
                .map(|(name, _)| name.trim().to_ascii_lowercase())
        })
        .any(|name| header_name_has_credential_material(&name))
}

pub(crate) fn header_name_has_credential_material(name: &str) -> bool {
    let name = name.trim().to_ascii_lowercase();
    name.is_empty() || matches!(
        name.as_str(),
        "authorization"
            | "cookie"
            | "cookie2"
            | "proxy-authorization"
            | "set-cookie"
            | "set-cookie2"
            | "x-api-key"
            | "x-auth-token"
            | "x-access-token"
    ) || [
        "auth",
        "credential",
        "key",
        "password",
        "passwd",
        "secret",
        "session",
        "signature",
        "token",
    ]
    .iter()
    .any(|marker| name.contains(marker))
}

const ARIA2_BROWSER_FALLBACK_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async fn prepare_normal_transfer(
    id: &str,
    epoch: u64,
    payload: &SpawnPayload,
    fallback_flags: &Aria2FallbackFlags,
    proxy_bypass: &str,
) -> Result<PreparedNormalTransfer, String> {
    prepare_normal_transfer_with_local_override_and_flags(
        id,
        epoch,
        payload,
        false,
        fallback_flags,
        proxy_bypass,
    )
    .await
}

#[cfg(test)]
async fn prepare_normal_transfer_with_local_override(
    id: &str,
    epoch: u64,
    payload: &SpawnPayload,
    allow_localhost: bool,
) -> Result<PreparedNormalTransfer, String> {
    prepare_normal_transfer_with_local_override_and_flags(
        id,
        epoch,
        payload,
        allow_localhost,
        &Aria2FallbackFlags::default(),
        "",
    )
    .await
}

struct PreparedUriCandidate {
    index: usize,
    uri: String,
    range_support: BoundedRangeSupport,
    credentials_allowed: bool,
}

enum NormalProbeOutcome {
    NonHttp {
        index: usize,
        uri: String,
        result: Result<bool, String>,
    },
    Http {
        index: usize,
        uri: String,
        elapsed_ms: u128,
        result: Result<HttpTransferProbe, String>,
    },
}

async fn prepare_normal_transfer_with_local_override_and_flags(
    id: &str,
    epoch: u64,
    payload: &SpawnPayload,
    allow_localhost: bool,
    fallback_flags: &Aria2FallbackFlags,
    proxy_bypass: &str,
) -> Result<PreparedNormalTransfer, String> {
    use futures_util::StreamExt as _;

    let credential_origin = reqwest::Url::parse(&payload.url)
        .map_err(|_| "normal download has an invalid primary URL".to_string())?;
    let requested =
        clamp_download_connections(payload.connections.unwrap_or(DOWNLOAD_CONNECTIONS_MIN));
    let raw_uris = crate::collect_download_uris(&payload.url, payload.mirrors.as_deref());
    let has_credentials = payload_has_credential_material(payload);

    // Keep primary-first ordering for size comparison and bound the number
    // of sockets opened when a download has many mirrors.
    let probes = futures_util::stream::iter(raw_uris.into_iter().enumerate().map(
        |(index, uri)| {
            let credential_origin = &credential_origin;
            async move {
                if !is_http_uri(&uri) {
                    let result = (|| -> Result<bool, String> {
                        let parsed = reqwest::Url::parse(&uri)
                            .map_err(|_| "SSRF blocked: Invalid URL".to_string())?;
                        if !allow_localhost {
                            crate::network::validate_url(
                                &parsed,
                                &["http", "https", "ftp", "sftp"],
                                crate::network::CredentialPolicy::Allow,
                            )?;
                        }
                        let uri_credentials_allowed =
                            can_forward_payload_credentials(credential_origin, &parsed);
                        if index > 0 && has_credentials && !uri_credentials_allowed {
                            return Err(
                                "credentialed mirrors must use the same origin as the primary URL"
                                    .to_string(),
                            );
                        }
                        Ok(uri_credentials_allowed)
                    })();
                    return NormalProbeOutcome::NonHttp { index, uri, result };
                }

                let probe_started = Instant::now();
                let result = probe_bounded_range_support_with_local_override(
                    &uri,
                    payload,
                    credential_origin,
                    allow_localhost,
                    fallback_flags,
                    proxy_bypass,
                )
                .await;
                NormalProbeOutcome::Http {
                    index,
                    uri,
                    elapsed_ms: probe_started.elapsed().as_millis(),
                    result,
                }
            }
        },
    ));
    let probe_outcomes: Vec<_> = probes
        .buffered(MAX_CONCURRENT_MIRROR_PROBES)
        .collect()
        .await;

    let mut expected_total_bytes: Option<u64> = None;
    let mut healthy_candidates: Vec<PreparedUriCandidate> = Vec::with_capacity(probe_outcomes.len());
    let mut fallback_candidates: Vec<PreparedUriCandidate> = Vec::new();
    let mut first_retryable_transport_error: Option<(String, &'static str)> = None;

    for outcome in probe_outcomes {
        match outcome {
            NormalProbeOutcome::NonHttp { index, uri, result } => {
                let uri_credentials_allowed = result?;
                healthy_candidates.push(PreparedUriCandidate {
                    index,
                    uri,
                    range_support: BoundedRangeSupport::Unknown,
                    credentials_allowed: uri_credentials_allowed,
                });
            }
            NormalProbeOutcome::Http {
                index,
                uri,
                elapsed_ms,
                result,
            } => match result {
                Ok(probe) => {
                    if index > 0 && has_credentials && !probe.credentials_allowed {
                        return Err(
                            "credentialed mirrors must use the same origin as the primary URL"
                                .to_string(),
                        );
                    }
                    if !probe.successful_response
                        && probe.range_support != BoundedRangeSupport::Unsupported
                    {
                        log::warn!(
                            "aria2 range probe [stage=range_probe id={} epoch={} host={} index={} result=http_error action=deprioritize elapsed_ms={}]",
                            id,
                            epoch,
                            uri_host_for_log(&uri),
                            index,
                            elapsed_ms
                        );
                        fallback_candidates.push(PreparedUriCandidate {
                            index,
                            uri: probe.final_uri,
                            range_support: probe.range_support,
                            credentials_allowed: probe.credentials_allowed,
                        });
                        continue;
                    }
                    if probe.successful_response {
                        if let (Some(expected), Some(actual)) =
                            (expected_total_bytes, probe.total_bytes)
                        {
                            if expected != actual {
                                log::warn!(
                                    "aria2 range probe [stage=range_probe id={} epoch={} host={} index={} result=size_mismatch expected={} actual={} action=exclude_uri elapsed_ms={}]",
                                    id,
                                    epoch,
                                    uri_host_for_log(&uri),
                                    index,
                                    expected,
                                    actual,
                                    elapsed_ms
                                );
                                continue;
                            }
                        }
                        if expected_total_bytes.is_none() {
                            expected_total_bytes = probe.total_bytes;
                        }
                    }
                    log::info!(
                        "aria2 range probe [stage=range_probe id={} epoch={} host={} support={} redirect_count={} credentials_allowed={} requested_connections={} elapsed_ms={}]",
                        id,
                        epoch,
                        uri_host_for_log(&uri),
                        probe.range_support.as_str(),
                        probe.redirect_count,
                        probe.credentials_allowed,
                        requested,
                        elapsed_ms
                    );
                    healthy_candidates.push(PreparedUriCandidate {
                        index,
                        uri: probe.final_uri,
                        range_support: probe.range_support,
                        credentials_allowed: probe.credentials_allowed,
                    });
                }
                Err(error) if is_fatal_range_probe_error(&error) => {
                    log::error!(
                        "aria2 redirect [stage=redirect id={} epoch={} host={} index={} result=rejected error_code={} requested_connections={} effective_connections=not_established elapsed_ms={}]",
                        id,
                        epoch,
                        uri_host_for_log(&uri),
                        index,
                        range_probe_error_code(&error),
                        requested,
                        elapsed_ms
                    );
                    if index > 0 {
                        // A broken secondary mirror must not abort a healthy
                        // primary transfer; exclude only the invalid mirror.
                        continue;
                    }
                    return Err(format!(
                        "normal transfer preflight rejected for {}: {}",
                        uri_host_for_log(&uri),
                        range_probe_error_code(&error)
                    ));
                }
                Err(error) => {
                    let error_code = range_probe_error_code(&error);
                    if first_retryable_transport_error.is_none() {
                        first_retryable_transport_error =
                            Some((uri_host_for_log(&uri), error_code));
                    }
                    log::warn!(
                        "aria2 range probe [stage=range_probe id={} epoch={} host={} index={} result=unreachable action=deprioritize error_code={} elapsed_ms={}]",
                        id,
                        epoch,
                        uri_host_for_log(&uri),
                        index,
                        error_code,
                        elapsed_ms
                    );
                    fallback_candidates.push(PreparedUriCandidate {
                        index,
                        uri,
                        range_support: BoundedRangeSupport::Unknown,
                        credentials_allowed: true,
                    });
                }
            },
        }
    }

    let mut candidates = if !healthy_candidates.is_empty() {
        healthy_candidates
    } else if has_credentials {
        if let Some((host, error_code)) = first_retryable_transport_error {
            return Err(format!(
                "normal transfer preflight is retryable for {host}: {error_code}"
            ));
        }
        fallback_candidates
    } else {
        fallback_candidates
    };

    // If requested > 1 and at least one candidate can segment (Supported or Unknown),
    // exclude candidates that rejected or ignored the Range request.
    let any_segmentable = candidates
        .iter()
        .any(|candidate| candidate.range_support != BoundedRangeSupport::Unsupported);
    if requested > 1 && any_segmentable {
        candidates.retain(|candidate| {
            if candidate.range_support == BoundedRangeSupport::Unsupported {
                log::warn!(
                    "aria2 range probe [stage=range_probe id={} epoch={} host={} index={} result=unsupported action=exclude_uri]",
                    id,
                    epoch,
                    uri_host_for_log(&candidate.uri),
                    candidate.index
                );
                false
            } else {
                true
            }
        });
    }

    let all_unsupported = !candidates.is_empty()
        && candidates
            .iter()
            .all(|candidate| candidate.range_support == BoundedRangeSupport::Unsupported);
    let connections = if all_unsupported && requested > 1 {
        log::warn!(
            "aria2 range probe [stage=range_probe id={} epoch={} result=unsupported action=single_connection]",
            id,
            epoch
        );
        effective_connections_for_range_support(requested, BoundedRangeSupport::Unsupported)
    } else {
        requested
    };

    let mut credentials_allowed = true;
    let mut seen = HashSet::with_capacity(candidates.len());
    let mut uris = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        credentials_allowed &= candidate.credentials_allowed;
        if seen.insert(candidate.uri.clone()) {
            uris.push(candidate.uri);
        }
    }

    if uris.is_empty() {
        return Err("normal download has no usable URI".to_string());
    }
    if has_credentials && !credentials_allowed {
        log::warn!(
            "aria2 redirect policy [{}]: stripping credentials after a cross-origin redirect",
            id
        );
    }
    Ok(PreparedNormalTransfer {
        uris,
        requested_connections: requested,
        effective_connections: connections,
        credentials_allowed,
        expected_total_bytes,
    })
}

fn is_fatal_range_probe_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("private/local ip not allowed")
        || lower.contains("invalid url")
        || lower.contains("no host")
        || lower.contains("unsupported scheme")
        || lower.contains("invalid range probe redirect")
        || lower.contains("range probe redirect uses an unsupported scheme")
        || lower.contains("range probe redirect has no valid location")
}

fn range_probe_error_code(error: &str) -> &'static str {
    let lower = error.to_ascii_lowercase();
    if lower.contains("proxy connection") {
        "proxy"
    } else if is_aria2_ipv6_unreachable_error(error) {
        "network is unreachable"
    } else if lower.contains("timed out") || lower.contains("timeout") {
        "timeout"
    } else if lower.contains("dns") || lower.contains("name resolution") {
        "dns"
    } else if lower.contains("private/local") {
        "ssrf_private_address"
    } else if lower.contains("redirect") {
        "redirect"
    } else if lower.contains("invalid") {
        "invalid_route"
    } else {
        match network_error_class(error) {
            "name_resolution" | "dns" => "dns",
            "ssrf_policy" => "ssrf_private_address",
            class => class,
        }
    }
}

fn transfer_preflight_error_code(error: &str) -> &'static str {
    if error
        .to_ascii_lowercase()
        .contains("credentialed mirrors must use the same origin")
    {
        "credential_policy"
    } else {
        range_probe_error_code(error)
    }
}

fn diagnostic_error_code(error: &str) -> String {
    aria2_error_code(error).unwrap_or_else(|| network_error_class(error).to_string())
}

fn is_http_uri(uri: &str) -> bool {
    reqwest::Url::parse(uri)
        .ok()
        .is_some_and(|url| matches!(url.scheme(), "http" | "https"))
}

fn uri_host_for_log(uri: &str) -> String {
    reqwest::Url::parse(uri)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .unwrap_or_else(|| "<unknown host>".to_string())
}

pub(crate) fn aria2_all_proxy_value(proxy: &str) -> Result<Option<String>, String> {
    crate::network::NetworkRoute::from_proxy(Some(proxy)).aria2_proxy_value()
}

pub(crate) fn proxy_route_for_log(proxy: Option<&str>) -> &'static str {
    match proxy.map(str::trim) {
        None | Some("") => "none",
        Some(value) if value.eq_ignore_ascii_case("none") => "disabled",
        Some(_) => "configured",
    }
}

#[cfg(test)]
async fn probe_bounded_range_support_local_test(
    uri: &str,
    payload: &SpawnPayload,
    credential_origin: &reqwest::Url,
) -> Result<HttpTransferProbe, String> {
    probe_bounded_range_support_with_local_override(
        uri,
        payload,
        credential_origin,
        true,
        &Aria2FallbackFlags::default(),
        "",
    )
    .await
}

async fn probe_bounded_range_support_with_local_override(
    uri: &str,
    payload: &SpawnPayload,
    credential_origin: &reqwest::Url,
    allow_localhost: bool,
    fallback_flags: &Aria2FallbackFlags,
    proxy_bypass: &str,
) -> Result<HttpTransferProbe, String> {
    crate::ensure_reqwest_crypto_provider();

    const MAX_PROBE_REDIRECTS: usize = 20;
    let mut current = reqwest::Url::parse(uri).map_err(|error| error.to_string())?;
    let mut credentials_allowed = can_forward_payload_credentials(credential_origin, &current);
    for redirect_count in 0..=MAX_PROBE_REDIRECTS {
        if !allow_localhost {
            crate::network::validate_url(
                &current,
                &["http", "https"],
                crate::network::CredentialPolicy::Allow,
            )?;
        }
        let hop_proxy = crate::network::apply_proxy_bypass_for_url(
            payload.proxy.clone(),
            current.as_str(),
            proxy_bypass,
        );
        let route = if allow_localhost {
            crate::network::NetworkRoute::Direct
        } else {
            crate::network::NetworkRoute::from_proxy(hop_proxy.as_deref())
        };
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(10));
        if fallback_flags.disable_ipv6_fallback
            && route.allows_direct_fallback()
            && !matches!(current.host(), Some(url::Host::Ipv6(_)))
        {
            builder = builder.local_address(std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED));
        }
        builder = route.configure_reqwest(builder)?;

        let client = builder
            .build()
            .map_err(|error| crate::format_reqwest_builder_error(&error))?;
        let mut request = client
            .get(current.clone())
            .header(reqwest::header::RANGE, "bytes=0-0")
            .header(reqwest::header::ACCEPT_ENCODING, "identity");
        let payload_has_ua = payload
            .user_agent
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
            || payload.headers.as_deref().is_some_and(|headers| {
                headers.lines().any(|line| {
                    line.split_once(':')
                        .is_some_and(|(name, _)| name.trim().eq_ignore_ascii_case("user-agent"))
                })
            });
        if fallback_flags.browser_ua_fallback || !payload_has_ua {
            request = request.header(reqwest::header::USER_AGENT, ARIA2_BROWSER_FALLBACK_USER_AGENT);
        }
        let response = apply_payload_headers(request, payload, credentials_allowed)
            .send()
            .await
            .map_err(|error| {
                if error.proxy_url().is_some() {
                    if error.is_timeout() {
                        "proxy connection timed out".to_string()
                    } else {
                        "proxy connection failed".to_string()
                    }
                } else if error.is_timeout() {
                    "range probe timed out".to_string()
                } else if error.is_dns() {
                    "DNS resolution failed".to_string()
                } else if crate::is_reqwest_ipv6_unreachable_error(&error) {
                    "network is unreachable".to_string()
                } else {
                    crate::redact_sensitive_text(&error.to_string())
                }
            })?;

        if response.status().is_redirection() {
            if redirect_count == MAX_PROBE_REDIRECTS {
                return Err("range probe redirect limit exceeded".to_string());
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| "range probe redirect has no valid Location".to_string())?;
            let next = current
                .join(location)
                .map_err(|error| format!("invalid range probe redirect: {error}"))?;
            if !matches!(next.scheme(), "http" | "https") {
                return Err("range probe redirect uses an unsupported scheme".to_string());
            }
            let (next, next_credentials_allowed) = apply_redirect_credentials_policy(
                credential_origin,
                credentials_allowed,
                next,
            );
            credentials_allowed = next_credentials_allowed;
            current = next;
            continue;
        }

        let content_range = response
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|value| value.to_str().ok())
            .and_then(parse_content_range);
        let successful_response = response.status().is_success()
            && (response.status() != reqwest::StatusCode::PARTIAL_CONTENT
                || matches!(content_range, Some((0, _, _))));
        let total_bytes = match response.status() {
            reqwest::StatusCode::PARTIAL_CONTENT => content_range.and_then(|(_, _, total)| total),
            reqwest::StatusCode::OK => response
                .headers()
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.trim().parse::<u64>().ok()),
            _ => None,
        };
        return Ok(HttpTransferProbe {
            final_uri: current.to_string(),
            range_support: classify_bounded_range_response(response.status(), content_range),
            credentials_allowed,
            redirect_count,
            successful_response,
            total_bytes,
        });
    }

    Err("range probe redirect loop exhausted".to_string())
}

fn can_forward_payload_credentials(original: &reqwest::Url, current: &reqwest::Url) -> bool {
    original.host() == current.host()
        && (original.port_or_known_default() == current.port_or_known_default()
            || (original.scheme() == "http"
                && current.scheme() == "https"
                && original.port_or_known_default() == Some(80)
                && current.port_or_known_default() == Some(443)))
        && (original.scheme() == current.scheme()
            || (original.scheme() == "http" && current.scheme() == "https"))
}

fn apply_redirect_credentials_policy(
    credential_origin: &reqwest::Url,
    credentials_already_allowed: bool,
    mut next: reqwest::Url,
) -> (reqwest::Url, bool) {
    let credentials_allowed = credentials_already_allowed
        && can_forward_payload_credentials(credential_origin, &next);
    if !credentials_allowed {
        let _ = next.set_username("");
        let _ = next.set_password(None);
    }
    (next, credentials_allowed)
}

fn apply_payload_headers(
    mut request: reqwest::RequestBuilder,
    payload: &SpawnPayload,
    include_credentials: bool,
) -> reqwest::RequestBuilder {
    if let Some(user_agent) = payload
        .user_agent
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        request = request.header(reqwest::header::USER_AGENT, user_agent);
    }
        if let Some(headers) = payload.headers.as_deref() {
            for line in headers
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
            {
                let Some((name, value)) = line.split_once(':') else {
                    continue;
                };
                let trimmed_name = name.trim();
                if trimmed_name.eq_ignore_ascii_case("range") {
                    continue;
                }
                if !include_credentials
                    && !matches!(
                        trimmed_name.to_ascii_lowercase().as_str(),
                        "referer" | "accept" | "accept-language"
                    )
                {
                    continue;
                }
                let Ok(name) = reqwest::header::HeaderName::from_bytes(trimmed_name.as_bytes()) else {
                    continue;
                };
                let Ok(value) = reqwest::header::HeaderValue::from_str(value.trim()) else {
                    continue;
                };
                request = request.header(name, value);
            }
        }
    if include_credentials {
        if let Some(cookies) = payload.cookies.as_deref().filter(|value| !value.is_empty()) {
            request = request.header(reqwest::header::COOKIE, cookies);
        }
        if let Some(username) = payload
            .username
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            request = request.basic_auth(username, payload.password.as_deref());
        }
    }
    request
}

fn apply_protocol_auth_options(
    options: &mut serde_json::Map<String, serde_json::Value>,
    payload: &SpawnPayload,
    uris: &[String],
) {
    let has_http = uris.iter().any(|uri| is_http_uri(uri));
    let has_ftp = uris.iter().any(|uri| {
        url::Url::parse(uri)
            .ok()
            .is_some_and(|parsed| matches!(parsed.scheme(), "ftp" | "sftp"))
    });
    let has_sftp = uris.iter().any(|uri| {
        url::Url::parse(uri)
            .ok()
            .is_some_and(|parsed| parsed.scheme() == "sftp")
    });
    if has_http {
        if let Some(user) = &payload.username {
            options.insert("http-user".to_string(), serde_json::json!(user));
        }
        if let Some(pass) = &payload.password {
            options.insert("http-passwd".to_string(), serde_json::json!(pass));
        }
    }
    if has_ftp {
        if let Some(user) = &payload.username {
            options.insert("ftp-user".to_string(), serde_json::json!(user));
        }
        if let Some(pass) = &payload.password {
            options.insert("ftp-passwd".to_string(), serde_json::json!(pass));
        }
    }
    if has_sftp {
        if let Some(fingerprint) = &payload.sftp_host_key_md {
            options.insert("ssh-host-key-md".to_string(), serde_json::json!(fingerprint));
        }
    }
}

fn apply_checksum_options(
    options: &mut serde_json::Map<String, serde_json::Value>,
    checksum: Option<&str>,
) {
    if let Some(chk) = checksum {
        let formatted_chk = if let Some((algo, digest)) = chk.split_once('=') {
            format!("{}={}", algo.to_ascii_lowercase(), digest)
        } else {
            chk.to_string()
        };
        options.insert("checksum".to_string(), serde_json::json!(formatted_chk));
        options.insert("check-integrity".to_string(), serde_json::json!("true"));
    }
}

struct Aria2NetworkPolicyError {
    host: String,
    message: String,
}

async fn validate_aria2_transfer_network_policy(
    uris: &[String],
) -> Result<(), Aria2NetworkPolicyError> {
    for uri in uris {
        let parsed = reqwest::Url::parse(uri).map_err(|_| Aria2NetworkPolicyError {
            host: uri_host_for_log(uri),
            message: "SSRF blocked: Invalid URL".to_string(),
        })?;
        if !matches!(parsed.scheme(), "http" | "https" | "ftp" | "sftp") {
            return Err(Aria2NetworkPolicyError {
                host: uri_host_for_log(uri),
                message: "Unsupported URL scheme".to_string(),
            });
        }
        // Keep this check immediately before addUri so every retry and every
        // mirror is fenced by the same literal-target policy. Hostname DNS
        // belongs to the selected consumer route and is intentionally not
        // performed here.
        if let Err(error) = crate::network::validate_url(
            &parsed,
            &["http", "https", "ftp", "sftp"],
            crate::network::CredentialPolicy::Allow,
        ) {
            return Err(Aria2NetworkPolicyError {
                host: uri_host_for_log(uri),
                message: error,
            });
        }
    }
    Ok(())
}

fn classify_bounded_range_response(
    status: reqwest::StatusCode,
    content_range: Option<(u64, u64, Option<u64>)>,
) -> BoundedRangeSupport {
    match status {
        // The server returned the full representation or rejected the range probe.
        reqwest::StatusCode::OK
        | reqwest::StatusCode::RANGE_NOT_SATISFIABLE
        | reqwest::StatusCode::METHOD_NOT_ALLOWED
        | reqwest::StatusCode::NOT_IMPLEMENTED
        | reqwest::StatusCode::BAD_REQUEST => BoundedRangeSupport::Unsupported,
        reqwest::StatusCode::PARTIAL_CONTENT
            if matches!(content_range, Some((0, 0, _))) =>
        {
            BoundedRangeSupport::Supported
        }
        _ => BoundedRangeSupport::Unknown,
    }
}

pub(crate) fn parse_content_range(value: &str) -> Option<(u64, u64, Option<u64>)> {
    let value = value.trim();
    let (unit, range) = value.split_once(' ')?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let (bounds, total) = range.split_once('/')?;
    let (start, end) = bounds.split_once('-')?;
    let start = start.trim().parse().ok()?;
    let end = end.trim().parse().ok()?;
    let total = if total.trim() == "*" {
        None
    } else {
        Some(total.trim().parse().ok()?)
    };
    if start > end || total.is_some_and(|total| end >= total) {
        return None;
    }
    Some((start, end, total))
}

/// Production spawner that delegates to the real aria2 RPC and yt-dlp runners.
pub struct ProductionSpawner {
    app_handle: AppHandle<tauri::Wry>,
}

const ARIA2_MIN_SPLIT_SIZE: &str = "1M";
const ARIA2_STREAM_PIECE_SELECTOR: &str = "default";
const ARIA2_DEFAULT_TORRENT_MAX_PEERS: u32 = 128;
const ARIA2_DEFAULT_TORRENT_PEER_SPEED_LIMIT: &str = "10M";
const MAX_TORRENT_MAX_PEERS: u32 = 1000;
pub(crate) const MAX_TORRENT_STOP_TIMEOUT: u32 = 7 * 24 * 60 * 60;
pub(crate) const MAX_TORRENT_PEER_DIAGNOSTICS: usize = 128;
const MAX_TORRENT_PEER_RESPONSE: usize = 4096;
pub(crate) const MAX_TORRENT_TRACKERS: usize = 64;
pub(crate) const MAX_TORRENT_TRACKER_BYTES: usize = 16 * 1024;

fn apply_aria2_connection_options(
    options: &mut serde_json::Map<String, serde_json::Value>,
    connections: i32,
) {
    let connections = clamp_download_connections(connections);
    options.insert(
        "split".to_string(),
        serde_json::json!(connections.to_string()),
    );
    options.insert(
        "max-connection-per-server".to_string(),
        serde_json::json!(connections.to_string()),
    );
    // aria2's 20M default suppresses segmentation for files smaller than
    // 40M. Keep the requested connection count useful for ordinary release
    // assets while retaining a 1M lower bound to avoid tiny range requests.
    options.insert(
        "min-split-size".to_string(),
        serde_json::json!(ARIA2_MIN_SPLIT_SIZE),
    );
    // Use aria2's default sparse midpoint selector so active connections spread
    // across the file, stream continuously on persistent sockets, and bisect the
    // largest remaining unrequested gap whenever a faster connection finishes.
    options.insert(
        "stream-piece-selector".to_string(),
        serde_json::json!(ARIA2_STREAM_PIECE_SELECTOR),
    );
}

fn normal_aria2_checkpoint_piece_length(header: &[u8; 14]) -> Option<u32> {
    // aria2 control format v1 (network byte order): version, extension
    // flags, info-hash length, and piece length. Normal transfers have
    // neither Torrent flags nor an info hash.
    if header[..10] != [0, 1, 0, 0, 0, 0, 0, 0, 0, 0] {
        return None;
    }
    let length = u32::from_be_bytes(header[10..].try_into().ok()?);
    (64 * 1024..=1024 * 1024 * 1024).contains(&length).then_some(length)
}

async fn normal_aria2_checkpoint_piece_length_at(path: &std::path::Path) -> Option<u32> {
    use tokio::io::AsyncReadExt;

    if !tokio::fs::symlink_metadata(path).await.ok()?.is_file() {
        return None;
    }
    let mut options = tokio::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let mut file = options.open(path).await.ok()?;
    if !file.metadata().await.ok()?.is_file() {
        return None;
    }
    let mut header = [0; 14];
    file.read_exact(&mut header).await.ok()?;
    normal_aria2_checkpoint_piece_length(&header)
}

fn adaptive_aria2_piece_size(expected_total_bytes: Option<u64>) -> &'static str {
    const MIB: u64 = 1024 * 1024;
    const GIB: u64 = 1024 * MIB;
    match expected_total_bytes {
        Some(bytes) if bytes <= 32 * MIB => "64K",
        Some(bytes) if bytes <= 256 * MIB => "128K",
        Some(bytes) if bytes <= 4 * GIB => "256K",
        Some(_) => "512K",
        None => "128K",
    }
}

fn apply_aria2_piece_options(
    options: &mut serde_json::Map<String, serde_json::Value>,
    dynamic_split: bool,
    checkpoint_piece_length: Option<u32>,
    expected_total_bytes: Option<u64>,
) {
    let adaptive = adaptive_aria2_piece_size(expected_total_bytes);
    if dynamic_split {
        // Keep min-split-size at the patched 64K floor on both fresh and
        // resumed transfers so active connections keep bisecting remaining
        // gaps almost all the way to EOF without early connection drop-off.
        options.insert("min-split-size".into(), serde_json::json!("64K"));
    }
    // Changing the piece length causes aria2 to restore complete pieces only.
    // Keep the existing layout on resume so partially written pieces survive.
    if let Some(length) = checkpoint_piece_length {
        options.insert("piece-length".into(), serde_json::json!(length.to_string()));
    } else if dynamic_split {
        options.insert("piece-length".into(), serde_json::json!(adaptive));
    }
}

fn aria2_add_uri_params(
    transfer_uris: Vec<String>,
    options: serde_json::Map<String, serde_json::Value>,
) -> serde_json::Value {
    serde_json::json!([transfer_uris, options])
}

fn new_aria2_transfer_gid() -> String {
    // Aria2 GIDs are 16 hexadecimal characters. A random GID also acts as an
    // idempotency key when an addUri/addTorrent response is lost: every retry
    // carries the same value, so Aria2 cannot admit a second transfer.
    uuid::Uuid::new_v4().simple().to_string()[..16].to_string()
}

fn apply_aria2_transfer_gid(
    options: &mut serde_json::Map<String, serde_json::Value>,
    gid: &str,
) {
    options.insert("gid".to_string(), serde_json::json!(gid));
}

async fn add_transfer_rpc_with_reconciliation<AddCall, AddFuture, StatusCall, StatusFuture>(
    method: &str,
    expected_gid: &str,
    deadline: Instant,
    mut add_call: AddCall,
    mut status_call: StatusCall,
) -> Result<serde_json::Value, String>
where
    AddCall: FnMut() -> AddFuture,
    AddFuture: Future<Output = Result<serde_json::Value, String>>,
    StatusCall: FnMut() -> StatusFuture,
    StatusFuture: Future<Output = Result<String, String>>,
{
    let mut ambiguous_add = false;
    let mut status_only = false;
    loop {
        if !status_only {
            match add_call().await {
                Ok(result) => return Ok(result),
                Err(error) => {
                    let transient = is_aria2_rpc_unavailable(&error);
                    if transient {
                        ambiguous_add = true;
                    }

                    if !transient && !ambiguous_add {
                        return Err(error);
                    }

                    // A transport timeout/reset does not tell us whether
                    // Aria2 admitted the transfer before the response was
                    // lost. Query the stable GID before retrying the add.
                    // If that status query is itself unavailable, retries
                    // still use the same GID and remain idempotent.
                    if status_call().await.is_ok() {
                        return Ok(serde_json::json!(expected_gid));
                    }
                    // Once a retry returns an application error after an
                    // earlier ambiguous transport failure, keep checking the
                    // original GID instead of repeatedly issuing an add that
                    // Aria2 may already have accepted.
                    if !transient {
                        status_only = true;
                    }
                    if Instant::now() >= deadline {
                        if ambiguous_add {
                            log::warn!(
                                "aria2 {method} for gid {expected_gid} remained ambiguous after retry reconciliation; handing the GID to the queue poller"
                            );
                            return Ok(serde_json::json!(expected_gid));
                        }
                        return Err(error);
                    }
                }
            }
        }

        if status_only {
            if status_call().await.is_ok() {
                return Ok(serde_json::json!(expected_gid));
            }
            if Instant::now() >= deadline {
                // The first add may have succeeded even though both its
                // response and subsequent status checks were unavailable.
                // Returning the stable GID lets normal queue reconciliation
                // either retain the live transfer or recover a missing one.
                log::warn!(
                    "aria2 {method} for gid {expected_gid} could not be verified; handing the GID to the queue poller"
                );
                return Ok(serde_json::json!(expected_gid));
            }
        }

        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

fn apply_aria2_normal_reliability_options(
    options: &mut serde_json::Map<String, serde_json::Value>,
    payload: &SpawnPayload,
    uri_count: usize,
) -> Result<(), String> {
    if payload.is_torrent {
        return Ok(());
    }
    let minimum_speed =
        normalize_minimum_normal_download_speed_kib(payload.minimum_normal_download_speed_kib)?;
    if minimum_speed > 0 {
        options.insert(
            "lowest-speed-limit".to_string(),
            serde_json::json!(format!("{minimum_speed}K")),
        );
    }
    if uri_count > 1 {
        let selector = if payload.adaptive_mirror_selection {
            "adaptive"
        } else {
            "feedback"
        };
        options.insert("uri-selector".to_string(), serde_json::json!(selector));
    }
    Ok(())
}

fn should_apply_aria2_connection_options(payload: &SpawnPayload) -> bool {
    !payload.is_torrent
}

fn apply_aria2_follow_options(
    options: &mut serde_json::Map<String, serde_json::Value>,
    payload: &SpawnPayload,
) {
    if !payload.is_torrent {
        // A generic addUri can point at a .torrent or Metalink file. Aria2
        // may then create a second, followed child GID, but Firelink
        // currently owns exactly one GID per download. Keep that unmanaged
        // child lifecycle impossible until parent/child ownership is modeled
        // end to end.
        options.insert(
            "follow-torrent".to_string(),
            serde_json::json!("false"),
        );
        options.insert(
            "follow-metalink".to_string(),
            serde_json::json!("false"),
        );
    }
}

fn format_aria2_torrent_number(value: f64, field: &str) -> Result<String, String> {
    if !value.is_finite() || value < 0.0 {
        return Err(format!("torrent {field} must be a finite non-negative number"));
    }
    Ok(value.to_string())
}

fn normalize_torrent_max_peers(value: Option<i64>) -> Result<Option<u32>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    if !(0..=i64::from(MAX_TORRENT_MAX_PEERS)).contains(&value) {
        return Err(format!(
            "torrent maximum peers must be between 0 and {MAX_TORRENT_MAX_PEERS}"
        ));
    }
    Ok(Some(value as u32))
}

fn normalize_torrent_peer_speed_limit(value: Option<&str>) -> Result<Option<String>, String> {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    crate::normalize_speed_limit_for_aria2(value)
        .map(Some)
        .ok_or_else(|| "torrent peer speed limit must be greater than zero".to_string())
}

pub(crate) fn normalize_torrent_stop_timeout(value: Option<u32>) -> Result<Option<u32>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value > MAX_TORRENT_STOP_TIMEOUT {
        return Err(format!(
            "torrent stall timeout must be between 0 and {MAX_TORRENT_STOP_TIMEOUT} seconds"
        ));
    }
    Ok(Some(value))
}

fn normalize_torrent_piece_priority_size(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() {
        return Err("torrent piece priority size must use a positive K or M value".to_string());
    }
    let Some((unit_start, unit)) = value.char_indices().next_back() else {
        return Err("torrent piece priority size must use a positive K or M value".to_string());
    };
    let amount = &value[..unit_start];
    let unit = unit.to_ascii_uppercase();
    if !matches!(unit, 'K' | 'M') || amount.is_empty() {
        return Err("torrent piece priority size must use a positive K or M value".to_string());
    }
    let amount = amount
        .parse::<u64>()
        .map_err(|_| "torrent piece priority size must use a positive K or M value".to_string())?;
    if amount == 0
        || (unit == 'M' && amount > MAX_TORRENT_PIECE_PRIORITY_SIZE_MIB)
        || (unit == 'K' && amount > MAX_TORRENT_PIECE_PRIORITY_SIZE_MIB * 1024)
    {
        return Err(format!(
            "torrent piece priority size must be between 1K and {}M",
            MAX_TORRENT_PIECE_PRIORITY_SIZE_MIB
        ));
    }
    Ok(format!("{amount}{unit}"))
}

pub(crate) fn normalize_torrent_prioritize_piece(
    value: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(raw) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if raw.len() > 64 {
        return Err("torrent piece priority is too long".to_string());
    }

    let mut head = None;
    let mut tail = None;
    for token in raw.split(',') {
        let token = token.trim();
        if token.is_empty() {
            return Err("torrent piece priority contains an empty entry".to_string());
        }
        let (keyword, size) = token
            .split_once('=')
            .map_or((token, None), |(keyword, size)| {
                (keyword.trim(), Some(size))
            });
        let keyword = keyword.to_ascii_lowercase();
        let normalized_size = size
            .map(normalize_torrent_piece_priority_size)
            .transpose()?;
        let normalized = normalized_size
            .map(|size| format!("{keyword}={size}"))
            .unwrap_or_else(|| keyword.clone());
        match keyword.as_str() {
            "head" => {
                if head.is_some() {
                    return Err("torrent piece priority cannot repeat head".to_string());
                }
                head = Some(normalized);
            }
            "tail" => {
                if tail.is_some() {
                    return Err("torrent piece priority cannot repeat tail".to_string());
                }
                tail = Some(normalized);
            }
            _ => return Err("torrent piece priority must use head and/or tail".to_string()),
        }
    }

    let mut normalized = Vec::with_capacity(2);
    if let Some(head) = head {
        normalized.push(head);
    }
    if let Some(tail) = tail {
        normalized.push(tail);
    }
    if normalized.is_empty() {
        return Ok(None);
    }
    Ok(Some(normalized.join(",")))
}

fn aria2_peer_number(value: Option<&serde_json::Value>) -> u64 {
    match value {
        Some(serde_json::Value::String(value)) => value.parse().unwrap_or_default(),
        Some(serde_json::Value::Number(value)) => value.as_u64().unwrap_or_default(),
        _ => 0,
    }
}

fn aria2_peer_ip(value: Option<&serde_json::Value>) -> Option<String> {
    let value = value?.as_str()?.trim();
    if value.is_empty() || value.len() > 64 || value.chars().any(char::is_control) {
        return None;
    }
    value.parse::<std::net::IpAddr>().ok().map(|ip| ip.to_string())
}

fn aria2_peer_port(value: Option<&serde_json::Value>) -> Option<u16> {
    match value {
        Some(serde_json::Value::String(value)) => value.parse().ok(),
        Some(serde_json::Value::Number(value)) => value.as_u64()?.try_into().ok(),
        _ => None,
    }
}

fn aria2_peer_bool(value: Option<&serde_json::Value>) -> bool {
    match value {
        Some(serde_json::Value::Bool(value)) => *value,
        Some(serde_json::Value::String(value)) => {
            value.eq_ignore_ascii_case("true") || value == "1"
        }
        _ => false,
    }
}

fn parse_torrent_availability_decimal(
    object: &serde_json::Map<String, serde_json::Value>,
    field: &str,
) -> Result<u64, String> {
    let value = object
        .get(field)
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| format!("aria2.tellStatus returned an invalid {field}"))?;
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(format!("aria2.tellStatus returned an invalid {field}"));
    }
    value
        .parse::<u64>()
        .map_err(|_| format!("aria2.tellStatus returned an invalid {field}"))
}

fn decode_torrent_availability_bitfield(
    value: &str,
    piece_count: u64,
) -> Result<Vec<u8>, String> {
    if piece_count == 0 || piece_count > MAX_TORRENT_PIECES_FOR_PROGRESS {
        return Err("Torrent availability has an unsupported piece count".to_string());
    }
    let byte_count = piece_count
        .checked_add(7)
        .and_then(|value| value.checked_div(8))
        .ok_or_else(|| "Torrent availability bitfield is oversized".to_string())?;
    let expected_hex_length = byte_count
        .checked_mul(2)
        .ok_or_else(|| "Torrent availability bitfield is oversized".to_string())?;
    if value.len() != usize::try_from(expected_hex_length).unwrap_or(usize::MAX)
        || !value.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("Torrent availability bitfield is malformed".to_string());
    }
    let mut bytes = Vec::with_capacity(byte_count as usize);
    for pair in value.as_bytes().chunks_exact(2) {
        let high = char::from(pair[0])
            .to_digit(16)
            .ok_or_else(|| "Torrent availability bitfield is malformed".to_string())?;
        let low = char::from(pair[1])
            .to_digit(16)
            .ok_or_else(|| "Torrent availability bitfield is malformed".to_string())?;
        bytes.push(((high << 4) | low) as u8);
    }
    if piece_count % 8 != 0 {
        let overflow_mask = (1u8 << (8 - piece_count as u8 % 8)) - 1;
        if bytes.last().is_some_and(|byte| byte & overflow_mask != 0) {
            return Err("Torrent availability bitfield has overflow bits".to_string());
        }
    }
    Ok(bytes)
}

fn torrent_availability_piece_is_set(bitfield: &[u8], index: usize) -> bool {
    bitfield[index / 8] & (1 << (7 - index % 8)) != 0
}

pub(crate) fn parse_torrent_availability(
    status: serde_json::Value,
    peers: serde_json::Value,
) -> Result<crate::ipc::TorrentAvailabilitySnapshot, String> {
    let status = status
        .as_object()
        .ok_or_else(|| "aria2.tellStatus returned malformed Torrent availability".to_string())?;
    let piece_count = parse_torrent_availability_decimal(status, "numPieces")?;
    let local_bitfield = status
        .get("bitfield")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "aria2.tellStatus has no Torrent availability bitfield yet".to_string())?;
    let local_bitfield = decode_torrent_availability_bitfield(local_bitfield, piece_count)?;
    let peers = peers
        .as_array()
        .ok_or_else(|| "aria2.getPeers returned a non-array result".to_string())?;
    if peers.len() > MAX_TORRENT_AVAILABILITY_PEERS {
        return Err("aria2.getPeers returned too many peers for availability".to_string());
    }
    let mut copies = vec![0u16; piece_count as usize];
    for index in 0..piece_count as usize {
        if torrent_availability_piece_is_set(&local_bitfield, index) {
            copies[index] = 1;
        }
    }
    for peer in peers {
        let Some(peer) = peer.as_object() else {
            // Peer projections are network-derived and may be incomplete
            // while Aria2 refreshes its peer table. Preserve the connected
            // count but omit an unusable contribution rather than failing
            // availability for the whole swarm.
            continue;
        };
        let Some(bitfield_value) = peer.get("bitfield") else {
            // Aria2 can report a connected peer before the handshake has
            // supplied its piece bitfield. Keep that peer in the connected
            // count, but do not let it make the whole availability snapshot
            // unavailable. A present, non-string bitfield remains malformed.
            continue;
        };
        let Some(bitfield) = bitfield_value.as_str() else {
            continue;
        };
        let Ok(bitfield) = decode_torrent_availability_bitfield(bitfield, piece_count) else {
            continue;
        };
        for index in 0..piece_count as usize {
            if torrent_availability_piece_is_set(&bitfield, index) {
                copies[index] = copies[index].saturating_add(1);
            }
        }
    }

    let minimum = copies.iter().copied().min().unwrap_or(0);
    let above_minimum = copies.iter().filter(|count| **count > minimum).count();
    let availability = minimum as f64 + above_minimum as f64 / piece_count as f64;
    let bucket_count = piece_count.min(256) as usize;
    let mut buckets = Vec::with_capacity(bucket_count);
    for bucket_index in 0..bucket_count {
        let start = piece_count * bucket_index as u64 / bucket_count as u64;
        let end = piece_count * (bucket_index as u64 + 1) / bucket_count as u64;
        let minimum_copies = copies[start as usize..end as usize]
            .iter()
            .copied()
            .min()
            .unwrap_or(0);
        buckets.push(crate::ipc::TorrentAvailabilityBucket { minimum_copies });
    }
    Ok(crate::ipc::TorrentAvailabilitySnapshot {
        piece_count,
        availability,
        connected_peers: peers.len().try_into().unwrap_or(u32::MAX),
        buckets,
    })
}

struct TorrentPeerCounts {
    listed_peers: u32,
    listed_seeders: u32,
}

fn torrent_peer_counts_from_array(
    peers: &[serde_json::Value],
) -> Result<TorrentPeerCounts, String> {
    if peers.len() > MAX_TORRENT_PEER_RESPONSE {
        return Err("aria2.getPeers returned too many peers".to_string());
    }
    if peers.iter().any(|peer| !peer.is_object()) {
        return Err("aria2.getPeers returned malformed peer data".to_string());
    }
    let mut total_seeders = 0u32;
    for peer in peers {
        let peer = peer
            .as_object()
            .ok_or_else(|| "aria2.getPeers returned malformed peer data".to_string())?;
        if aria2_peer_bool(peer.get("seeder")) {
            total_seeders = total_seeders.saturating_add(1);
        }
    }
    Ok(TorrentPeerCounts {
        listed_peers: u32::try_from(peers.len()).unwrap_or(u32::MAX),
        listed_seeders: total_seeders,
    })
}

pub(crate) fn parse_torrent_peer_diagnostics(
    result: serde_json::Value,
) -> Result<crate::ipc::TorrentPeerDiagnostics, String> {
    let peers = result
        .as_array()
        .ok_or_else(|| "aria2.getPeers returned a non-array result".to_string())?;
    let summary = torrent_peer_counts_from_array(peers)?;
    let mut sanitized = Vec::with_capacity(peers.len().min(MAX_TORRENT_PEER_DIAGNOSTICS));

    for peer in peers.iter().take(MAX_TORRENT_PEER_DIAGNOSTICS) {
        let peer = peer
            .as_object()
            .ok_or_else(|| "aria2.getPeers returned malformed peer data".to_string())?;
        let seeder = aria2_peer_bool(peer.get("seeder"));
        sanitized.push(crate::ipc::TorrentPeer {
            ip: aria2_peer_ip(peer.get("ip")),
            port: aria2_peer_port(peer.get("port")),
            download_speed: aria2_peer_number(peer.get("downloadSpeed")),
            upload_speed: aria2_peer_number(peer.get("uploadSpeed")),
            seeder,
            am_choking: aria2_peer_bool(peer.get("amChoking")),
            peer_choking: aria2_peer_bool(peer.get("peerChoking")),
        });
    }

    Ok(crate::ipc::TorrentPeerDiagnostics {
        listed_peers: summary.listed_peers,
        listed_seeders: summary.listed_seeders,
        peers: sanitized,
        truncated: peers.len() > MAX_TORRENT_PEER_DIAGNOSTICS,
    })
}

fn parse_aria2_decimal(value: Option<&serde_json::Value>, field: &str) -> Result<u64, String> {
    let value = value
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| format!("aria2.getFiles returned an invalid {field}"))?;
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(format!("aria2.getFiles returned an invalid {field}"));
    }
    value
        .parse::<u64>()
        .map_err(|_| format!("aria2.getFiles returned an invalid {field}"))
}

fn parse_aria2_selected(value: Option<&serde_json::Value>) -> Result<bool, String> {
    match value {
        Some(serde_json::Value::String(value)) if value == "true" => Ok(true),
        Some(serde_json::Value::String(value)) if value == "false" => Ok(false),
        Some(serde_json::Value::Bool(value)) => Ok(*value),
        _ => Err("aria2.getFiles returned an invalid selected flag".to_string()),
    }
}

pub(crate) fn parse_torrent_file_progress(
    result: serde_json::Value,
    metadata_files: &[crate::ipc::TorrentFile],
    padding_files: &[crate::ipc::TorrentFile],
) -> Result<crate::ipc::TorrentFileProgressSnapshot, String> {
    let files = result
        .as_array()
        .ok_or_else(|| "aria2.getFiles returned a non-array result".to_string())?;
    if files.len() != metadata_files.len() + padding_files.len() {
        return Err("aria2.getFiles returned an unexpected file count".to_string());
    }

    let metadata_by_index: HashMap<_, _> = metadata_files
        .iter()
        .chain(padding_files)
        .map(|file| (file.index, file))
        .collect();
    let mut parsed = HashMap::<u32, crate::ipc::TorrentFileProgress>::with_capacity(files.len());
    for file in files {
        let object = file
            .as_object()
            .ok_or_else(|| "aria2.getFiles returned malformed file data".to_string())?;
        let index = parse_aria2_decimal(object.get("index"), "file index")?
            .try_into()
            .map_err(|_| "aria2.getFiles returned an invalid file index".to_string())?;
        let metadata = metadata_by_index
            .get(&index)
            .ok_or_else(|| "aria2.getFiles returned an unknown file index".to_string())?;
        if parsed.contains_key(&index) {
            return Err("aria2.getFiles returned a duplicate file index".to_string());
        }
        let length = parse_aria2_decimal(object.get("length"), "file length")?;
        if length != metadata.length {
            return Err("aria2.getFiles returned a mismatched file length".to_string());
        }
        let completed_length = parse_aria2_decimal(
            object.get("completedLength"),
            "completed file length",
        )?;
        if completed_length > length {
            return Err("aria2.getFiles returned over-complete file data".to_string());
        }
        parsed.insert(
            index,
            crate::ipc::TorrentFileProgress {
                index,
                relative_path: metadata.path.clone(),
                length,
                completed_length,
                selected: parse_aria2_selected(object.get("selected"))?,
            },
        );
    }

    let files = metadata_files
        .iter()
        .map(|metadata| {
            parsed
                .remove(&metadata.index)
                .ok_or_else(|| "aria2.getFiles returned a missing file index".to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(crate::ipc::TorrentFileProgressSnapshot { files })
}

fn parse_aria2_status_decimal(
    object: &serde_json::Map<String, serde_json::Value>,
    field: &str,
) -> Result<u64, String> {
    let value = object
        .get(field)
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| format!("aria2.tellStatus returned an invalid {field}"))?;
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(format!("aria2.tellStatus returned an invalid {field}"));
    }
    value
        .parse::<u64>()
        .map_err(|_| format!("aria2.tellStatus returned an invalid {field}"))
}

fn decode_torrent_piece_bitfield(
    value: &str,
    num_pieces: u64,
) -> Result<Vec<u8>, String> {
    if num_pieces == 0 {
        return Err("aria2.tellStatus returned a non-positive piece count".to_string());
    }
    if num_pieces > MAX_TORRENT_PIECES_FOR_PROGRESS {
        return Err("aria2.tellStatus returned an unsupported piece count".to_string());
    }
    let byte_count = num_pieces
        .checked_add(7)
        .and_then(|value| value.checked_div(8))
        .ok_or_else(|| "aria2.tellStatus returned an unsupported piece count".to_string())?;
    let hex_length = byte_count
        .checked_mul(2)
        .ok_or_else(|| "aria2.tellStatus returned an oversized bitfield".to_string())?;
    if value.len() != usize::try_from(hex_length).unwrap_or(usize::MAX)
        || !value.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("aria2.tellStatus returned an invalid piece bitfield".to_string());
    }

    let mut bytes = Vec::with_capacity(usize::try_from(byte_count).unwrap_or_default());
    for pair in value.as_bytes().chunks_exact(2) {
        let high = char::from(pair[0]).to_digit(16).ok_or_else(|| {
            "aria2.tellStatus returned an invalid piece bitfield".to_string()
        })?;
        let low = char::from(pair[1]).to_digit(16).ok_or_else(|| {
            "aria2.tellStatus returned an invalid piece bitfield".to_string()
        })?;
        bytes.push(((high << 4) | low) as u8);
    }

    let remainder = (num_pieces % 8) as u8;
    if remainder != 0 {
        let overflow_mask = (1u8 << (8 - remainder)) - 1;
        if bytes.last().is_some_and(|byte| byte & overflow_mask != 0) {
            return Err("aria2.tellStatus returned set overflow bits".to_string());
        }
    }
    Ok(bytes)
}

fn torrent_piece_is_complete(bitfield: &[u8], index: u64) -> bool {
    let byte = bitfield[(index / 8) as usize];
    byte & (1 << (7 - (index % 8))) != 0
}

pub(crate) fn parse_torrent_piece_progress(
    result: serde_json::Value,
) -> Result<crate::ipc::TorrentPieceProgressSnapshot, String> {
    let object = result
        .as_object()
        .ok_or_else(|| "aria2.tellStatus returned malformed piece progress".to_string())?;
    let piece_length = parse_aria2_status_decimal(object, "pieceLength")?;
    let num_pieces = parse_aria2_status_decimal(object, "numPieces")?;
    if piece_length == 0 {
        return Err("aria2.tellStatus returned a non-positive piece length".to_string());
    }
    let bitfield = object
        .get("bitfield")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "aria2.tellStatus has no piece bitfield yet".to_string())?;
    let bitfield = decode_torrent_piece_bitfield(bitfield, num_pieces)?;
    let completed_pieces = (0..num_pieces)
        .filter(|index| torrent_piece_is_complete(&bitfield, *index))
        .count() as u64;

    let bucket_count = num_pieces.min(256) as usize;
    let mut buckets = Vec::with_capacity(bucket_count);
    for bucket_index in 0..bucket_count {
        let start = num_pieces * bucket_index as u64 / bucket_count as u64;
        let end = num_pieces * (bucket_index as u64 + 1) / bucket_count as u64;
        let bucket_length = end.saturating_sub(start);
        let completed = (start..end)
            .filter(|index| torrent_piece_is_complete(&bitfield, *index))
            .count() as u64;
        let percentage = if bucket_length == 0 {
            0
        } else {
            ((completed * 100) / bucket_length).min(100) as u8
        };
        buckets.push(percentage);
    }

    Ok(crate::ipc::TorrentPieceProgressSnapshot {
        piece_length,
        num_pieces,
        completed_pieces,
        buckets,
    })
}

pub(crate) fn normalize_torrent_tracker_uri(value: &str) -> Result<String, String> {
    let token = value.trim();
    if token.is_empty() {
        return Err("torrent tracker URI is empty".to_string());
    }
    if token.chars().any(char::is_control) {
        return Err("torrent tracker URI contains a control character".to_string());
    }
    let parsed = reqwest::Url::parse(token).map_err(|_| "torrent tracker URI is invalid".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https" | "udp") {
        return Err("torrent tracker URI must use http, https, or udp".to_string());
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err("torrent tracker URI must include a host".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("torrent tracker URI must not contain credentials".to_string());
    }
    if parsed.fragment().is_some() {
        return Err("torrent tracker URI must not contain a fragment".to_string());
    }
    crate::network::validate_url(
        &parsed,
        &["http", "https", "udp"],
        crate::network::CredentialPolicy::Allow,
    )?;
    Ok(parsed.to_string())
}

fn normalize_torrent_tracker_list(
    value: Option<&str>,
    allow_wildcard: bool,
) -> Result<Option<String>, String> {
    let Some(raw) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if raw.len() > MAX_TORRENT_TRACKER_BYTES {
        return Err(format!(
            "torrent tracker list must be at most {MAX_TORRENT_TRACKER_BYTES} bytes"
        ));
    }

    let mut trackers = Vec::new();
    let mut wildcard = false;
    let mut serialized_bytes = 0usize;
    for line in raw.split(['\r', '\n']) {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        for token in line.split(',') {
            let token = token.trim();
            if token.is_empty() {
                return Err("torrent tracker list contains an empty entry".to_string());
            }
            if allow_wildcard && token == "*" {
                if !trackers.is_empty() {
                    return Err(
                        "torrent tracker exclusion wildcard cannot be combined with tracker URLs"
                            .to_string(),
                    );
                }
                wildcard = true;
                continue;
            }
            if wildcard {
                return Err(
                    "torrent tracker exclusion wildcard cannot be combined with tracker URLs"
                        .to_string(),
                );
            }
            let normalized = normalize_torrent_tracker_uri(token)?;
            if trackers.iter().any(|tracker| tracker == &normalized) {
                continue;
            }
            if trackers.len() >= MAX_TORRENT_TRACKERS {
                return Err(format!(
                    "torrent tracker list must contain at most {MAX_TORRENT_TRACKERS} trackers"
                ));
            }
            serialized_bytes = serialized_bytes
                .checked_add(normalized.len())
                .and_then(|bytes| bytes.checked_add(if trackers.is_empty() { 0 } else { 1 }))
                .ok_or_else(|| "torrent tracker list is too large".to_string())?;
            if serialized_bytes > MAX_TORRENT_TRACKER_BYTES {
                return Err(format!(
                    "torrent tracker list must be at most {MAX_TORRENT_TRACKER_BYTES} bytes"
                ));
            }
            trackers.push(normalized);
        }
    }

    if wildcard {
        return Ok(Some("*".to_string()));
    }
    if trackers.is_empty() {
        return Ok(None);
    }
    Ok(Some(trackers.join(",")))
}

pub(crate) fn normalize_torrent_trackers(value: Option<&str>) -> Result<Option<String>, String> {
    normalize_torrent_tracker_list(value, false)
}

pub(crate) fn validate_torrent_tracker_destinations(trackers: &[String]) -> Result<(), String> {
    for tracker in trackers {
        normalize_torrent_tracker_uri(tracker)?;
    }
    Ok(())
}

pub(crate) fn normalize_torrent_exclude_trackers(
    value: Option<&str>,
) -> Result<Option<String>, String> {
    normalize_torrent_tracker_list(value, true)
}

fn normalize_torrent_tracker_timeout(value: Option<u32>, field: &str) -> Result<Option<u32>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    if !(1..=MAX_TORRENT_TRACKER_TIMEOUT).contains(&value) {
        return Err(format!(
            "torrent {field} must be between 1 and {MAX_TORRENT_TRACKER_TIMEOUT} seconds"
        ));
    }
    Ok(Some(value))
}

pub(crate) fn normalize_torrent_tracker_connect_timeout(
    value: Option<u32>,
) -> Result<Option<u32>, String> {
    normalize_torrent_tracker_timeout(value, "tracker connect timeout")
}

pub(crate) fn normalize_torrent_tracker_request_timeout(
    value: Option<u32>,
) -> Result<Option<u32>, String> {
    normalize_torrent_tracker_timeout(value, "tracker timeout")
}

pub(crate) fn normalize_torrent_tracker_interval(
    value: Option<u32>,
) -> Result<Option<u32>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value > MAX_TORRENT_TRACKER_INTERVAL {
        return Err(format!(
            "torrent tracker interval must be between 0 and {MAX_TORRENT_TRACKER_INTERVAL} seconds"
        ));
    }
    Ok(Some(value))
}

pub(crate) fn normalize_torrent_encryption_policy(
    value: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(raw) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    match raw {
        "disabled" => Ok(None),
        "require-crypto" => Ok(Some("require-crypto".to_string())),
        "force-encryption" => Ok(Some("force-encryption".to_string())),
        _ => Err(
            "torrent encryption policy must be disabled, require-crypto, or force-encryption"
                .to_string(),
        ),
    }
}

fn apply_aria2_torrent_options(
    options: &mut serde_json::Map<String, serde_json::Value>,
    payload: &SpawnPayload,
) -> Result<(), String> {
    if !payload.is_torrent {
        return Ok(());
    }

    if payload.torrent_verify_only {
        options.insert("check-integrity".to_string(), serde_json::json!("true"));
        options.insert("hash-check-only".to_string(), serde_json::json!("true"));
        options.insert("seed-time".to_string(), serde_json::json!("0"));
        options.insert("seed-ratio".to_string(), serde_json::json!("0"));
        options.insert("bt-hash-check-seed".to_string(), serde_json::json!("false"));
        options.insert("bt-seed-unverified".to_string(), serde_json::json!("false"));
        return Ok(());
    }

    let encryption_policy =
        normalize_torrent_encryption_policy(payload.torrent_encryption_policy.as_deref())?;
    let (force_encryption, require_crypto, min_crypto_level) =
        match encryption_policy.as_deref() {
            Some("require-crypto") => (false, true, "plain"),
            Some("force-encryption") => (true, true, "arc4"),
            None => (false, false, "plain"),
            Some(policy) => {
                return Err(format!("unsupported normalized Torrent encryption policy: {policy}"));
            }
        };
    options.insert(
        "bt-force-encryption".to_string(),
        serde_json::json!(force_encryption.to_string()),
    );
    options.insert(
        "bt-require-crypto".to_string(),
        serde_json::json!(require_crypto.to_string()),
    );
    options.insert(
        "bt-min-crypto-level".to_string(),
        serde_json::json!(min_crypto_level),
    );
    // Keep metadata probing and generic .torrent following out of the normal
    // transfer policy. A direct magnet still has an Aria2 metadata parent;
    // QueueManager adopts its validated payload child explicitly.
    options.insert("bt-metadata-only".to_string(), serde_json::json!("false"));
    options.insert("bt-save-metadata".to_string(), serde_json::json!("false"));
    options.insert("follow-torrent".to_string(), serde_json::json!("false"));
    let seed_time = payload
        .torrent_seed_time
        .map(|value| format_aria2_torrent_number(value, "seed time"))
        .transpose()?;
    let seed_ratio = payload
        .torrent_seed_ratio
        .map(|value| format_aria2_torrent_number(value, "seed ratio"))
        .transpose()?;

    // Aria2 treats seed-time=0 as an explicit disable. Omit it when a ratio
    // policy exists so ratio-only and unlimited-ratio policies remain active.
    // With no policy, keep the explicit zero to prevent daemon defaults from
    // turning a normal Torrent download into an untracked seeding lifecycle.
    if seed_ratio.is_none() || payload.torrent_seed_time.is_some_and(|value| value > 0.0) {
        options.insert(
            "seed-time".to_string(),
            serde_json::json!(seed_time.unwrap_or_else(|| "0".to_string())),
        );
    }

    if let Some(seed_ratio) = seed_ratio {
        options.insert("seed-ratio".to_string(), serde_json::json!(seed_ratio));
    } else if payload.torrent_seed_time.is_some_and(|value| value > 0.0) {
        // Aria2 defaults seed-ratio to 1.0 when omitted, which stops time-based
        // seeding as soon as ratio reaches 1.0. Explicitly set 0.0 (unlimited)
        // when only seed-time is configured.
        options.insert("seed-ratio".to_string(), serde_json::json!("0.0"));
    }

    if let Some(upload_limit) = payload.torrent_upload_limit.as_deref() {
        let normalized = crate::aria2_speed_limit_wire_value(upload_limit)
            .ok_or_else(|| "torrent upload limit must be greater than zero".to_string())?;
        options.insert("max-upload-limit".to_string(), serde_json::json!(normalized));
    }

    if let Some(max_peers) = payload.torrent_max_peers {
        if max_peers > MAX_TORRENT_MAX_PEERS {
            return Err(format!(
                "torrent maximum peers must be between 0 and {MAX_TORRENT_MAX_PEERS}"
            ));
        }
        options.insert(
            "bt-max-peers".to_string(),
            serde_json::json!(max_peers.to_string()),
        );
    }

    if let Some(peer_speed_limit) = payload.torrent_peer_speed_limit.as_deref() {
        let normalized = normalize_torrent_peer_speed_limit(Some(peer_speed_limit))?
            .and_then(|value| crate::aria2_speed_limit_wire_value(&value))
            .ok_or_else(|| "torrent peer speed limit must be greater than zero".to_string())?;
        options.insert(
            "bt-request-peer-speed-limit".to_string(),
            serde_json::json!(normalized),
        );
    }
    if let Some(trackers) = normalize_torrent_trackers(payload.torrent_trackers.as_deref())? {
        options.insert("bt-tracker".to_string(), serde_json::json!(trackers));
    }
    if let Some(trackers) =
        normalize_torrent_exclude_trackers(payload.torrent_exclude_trackers.as_deref())?
    {
        options.insert("bt-exclude-tracker".to_string(), serde_json::json!(trackers));
    }
    if let Some(timeout) = normalize_torrent_tracker_connect_timeout(
        payload.torrent_tracker_connect_timeout,
    )? {
        options.insert(
            "bt-tracker-connect-timeout".to_string(),
            serde_json::json!(timeout.to_string()),
        );
    }
    if let Some(timeout) =
        normalize_torrent_tracker_request_timeout(payload.torrent_tracker_timeout)?
    {
        options.insert(
            "bt-tracker-timeout".to_string(),
            serde_json::json!(timeout.to_string()),
        );
    }
    if let Some(interval) = normalize_torrent_tracker_interval(payload.torrent_tracker_interval)? {
        options.insert(
            "bt-tracker-interval".to_string(),
            serde_json::json!(interval.to_string()),
        );
    }
    if let Some(stop_timeout) = normalize_torrent_stop_timeout(payload.torrent_stop_timeout)? {
        options.insert(
            "bt-stop-timeout".to_string(),
            serde_json::json!(stop_timeout.to_string()),
        );
    }
    if let Some(piece_priority) =
        normalize_torrent_prioritize_piece(payload.torrent_prioritize_piece.as_deref())?
    {
        options.insert(
            "bt-prioritize-piece".to_string(),
            serde_json::json!(piece_priority),
        );
    }
    if payload.torrent_remove_unselected_file {
        let Some(indices) = payload.torrent_file_indices.as_deref() else {
            return Err(
                "removing unselected Torrent files requires selecting a subset of files"
                    .to_string(),
            );
        };
        if indices.is_empty() {
            return Err("torrent file selection is invalid".to_string());
        }
        options.insert(
            "bt-remove-unselected-file".to_string(),
            serde_json::json!("true"),
        );
    }
    let allocation = normalize_torrent_file_allocation(payload.torrent_file_allocation.as_deref())?;
    options.insert("file-allocation".to_string(), serde_json::json!(allocation));
    // A fresh daemon may be restoring a seeder whose completed files no
    // longer have an Aria2 control file. Verify existing data so the daemon
    // can reuse it without allowing overwrite or seeding unchecked bytes.
    let seeding_requested = torrent_seeding_requested(payload);
    if payload.torrent_check_integrity {
        options.insert(
            "check-integrity".to_string(),
            serde_json::json!("true"),
        );
        options.insert(
            "bt-hash-check-seed".to_string(),
            serde_json::json!(seeding_requested.to_string()),
        );
    }
    if payload.torrent_check_integrity || seeding_requested {
        // Do not let a daemon-wide bt-seed-unverified setting bypass the
        // explicit per-download integrity policy.
        options.insert(
            "bt-seed-unverified".to_string(),
            serde_json::json!("false"),
        );
    }
    Ok(())
}

fn apply_aria2_header_options(
    options: &mut serde_json::Map<String, serde_json::Value>,
    payload: &SpawnPayload,
    credentials_allowed: bool,
) {
    if payload.is_torrent {
        return;
    }
    let mut header_list = Vec::new();
    if credentials_allowed {
        if let Some(cookies) = &payload.cookies {
            header_list.push(format!("Cookie: {cookies}"));
        }
    }
    if let Some(headers) = &payload.headers {
        for line in headers.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if !credentials_allowed {
                let is_safe_header = trimmed.split_once(':').is_some_and(|(name, _)| {
                    matches!(
                        name.trim().to_ascii_lowercase().as_str(),
                        "referer" | "accept" | "accept-language"
                    )
                });
                if !is_safe_header {
                    continue;
                }
            }
            header_list.push(trimmed.to_string());
        }
    }
    if !header_list.is_empty() {
        options.insert("header".to_string(), serde_json::json!(header_list));
    }
}

impl ProductionSpawner {
    pub fn new(app_handle: AppHandle<tauri::Wry>) -> Self {
        Self { app_handle }
    }

    async fn add_transfer_rpc(
        &self,
        state: &crate::AppState,
        method: &str,
        params: &serde_json::Value,
        expected_gid: &str,
    ) -> Result<serde_json::Value, String> {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        loop {
            let port = state
                .aria2_port
                .load(std::sync::atomic::Ordering::Acquire);
            if port == 0 {
                let (startup_error, permanent_failure) = self
                    .app_handle
                    .state::<crate::Aria2DaemonGuard>()
                    .startup_failure_snapshot();
                if let Some(error) = aria2_startup_failure_for_port(
                    port,
                    startup_error.as_deref(),
                    permanent_failure,
                ) {
                    return Err(error);
                }
                if std::time::Instant::now() >= deadline {
                    return Err("aria2 daemon did not become ready within 15 seconds".to_string());
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                continue;
            }

            let secret = state.aria2_secret.clone();
            let secret_for_status = secret.clone();
            let method_for_call = method.to_string();
            let params_for_call = params.clone();
            let gid_for_status = expected_gid.to_string();
            return add_transfer_rpc_with_reconciliation(
                method,
                expected_gid,
                deadline,
                move || {
                    let secret = secret.clone();
                    let method = method_for_call.clone();
                    let params = params_for_call.clone();
                    async move { crate::rpc_call(port, &secret, &method, params).await }
                },
                move || {
                    let secret = secret_for_status.clone();
                    let gid = gid_for_status.clone();
                    async move { crate::aria2_download_status(port, &secret, &gid).await }
                },
            )
            .await;
        }
    }

    async fn control_seed_rpc(
        &self,
        gid: &str,
        method: &str,
    ) -> Result<Aria2SeedControlOutcome, String> {
        let state = self.app_handle.state::<crate::AppState>();
        let port = state.aria2_port.load(std::sync::atomic::Ordering::Relaxed);
        let secret = &state.aria2_secret;
        let rpc_error = match crate::rpc_call(port, secret, method, serde_json::json!([gid])).await {
            Ok(result) => crate::ensure_aria2_gid_result(method, gid, &result)
                .err()
                .map(|error| error.to_string()),
            Err(error) => Some(crate::redact_sensitive_text(&error.to_string())),
        };
        let status = crate::aria2_download_status(port, secret, gid)
            .await
            .map_err(|error| {
                rpc_error
                    .as_ref()
                    .map(|rpc_error| format!("{rpc_error}; status verification failed: {error}"))
                    .unwrap_or_else(|| format!("status verification failed: {error}"))
            })?;
        let outcome = match status.as_str() {
            "active" | "waiting" => Aria2SeedControlOutcome::Resumed,
            "paused" => Aria2SeedControlOutcome::Paused,
            "complete" => Aria2SeedControlOutcome::Complete,
            other => {
                return Err(format!(
                    "aria2 {method} left gid {gid} in unhandled state {other}"
                ));
            }
        };
        if let Some(error) = rpc_error {
            log::warn!(
                "aria2 {method} for seed gid {} returned an error after status verification: {}",
                gid,
                error
            );
        }
        Ok(outcome)
    }
}

#[async_trait::async_trait]
impl SidecarSpawner for ProductionSpawner {
    async fn add_uri(&self, id: &str, payload: &SpawnPayload) -> Result<String, String> {
        let state = self.app_handle.state::<crate::AppState>();
        let (startup_error, permanent_failure) = self
            .app_handle
            .state::<crate::Aria2DaemonGuard>()
            .startup_failure_snapshot();
        if let Some(error) = aria2_startup_failure_for_port(
            state
                .aria2_port
                .load(std::sync::atomic::Ordering::Acquire),
            startup_error.as_deref(),
            permanent_failure,
        ) {
            return Err(error);
        }
        let attempt_epoch = state.queue_manager.current_aria2_control_epoch(id).await;
        let admission_started = Instant::now();
        let mut options = serde_json::Map::new();
        let expected_gid = new_aria2_transfer_gid();
        apply_aria2_transfer_gid(&mut options, &expected_gid);
        // Keep hostname resolution route-aware and non-blocking for every
        // normal and Torrent transfer. When the Firelink route contract is
        // available, transfers use NativeAsyncResolver on background worker
        // threads to honor TUN, VPN, and proxy routes without blocking Aria2's
        // single-threaded event loop. Stock Aria2 builds fall back to clean
        // standard resolver options without unsupported flags.
        let route_contract_available = self
            .app_handle
            .state::<crate::Aria2DaemonGuard>()
            .route_contract_available();
        let fallback_flags = state
            .queue_manager
            .aria2_fallback_flags
            .lock()
            .await
            .get(id)
            .cloned()
            .unwrap_or_default();
        if fallback_flags.resolver_fallback {
            crate::network::apply_aria2_system_resolver_for_daemon(&mut options, true);
        } else {
            crate::network::apply_aria2_transfer_resolver(
                &mut options,
                route_contract_available,
            );
        }
        if fallback_flags.disable_ipv6_fallback {
            options.insert("disable-ipv6".to_string(), serde_json::json!("true"));
        }
        let mut connection_options = None;
        let resolved_dest = crate::resolve_path(&payload.destination, &self.app_handle);
        if !crate::is_safe_path(&resolved_dest, &self.app_handle) {
            return Err("Path traversal blocked".to_string());
        }
        if payload.is_torrent {
            crate::torrent::validate_output_name(&payload.filename)?;
        }
        let proxy_bypass = crate::network::load_proxy_bypass(&self.app_handle).await;
        let requested_non_torrent_uris = if payload.is_torrent {
            Vec::new()
        } else {
            crate::collect_download_uris(&payload.url, payload.mirrors.as_deref())
        };
        let wildcard_bypass_all = crate::network::proxy_bypass_has_wildcard_all(&proxy_bypass);
        let all_uris_bypassed = wildcard_bypass_all
            || (!requested_non_torrent_uris.is_empty()
                && !proxy_bypass.trim().is_empty()
                && requested_non_torrent_uris
                    .iter()
                    .all(|uri| crate::network::url_matches_proxy_bypass(uri, &proxy_bypass)));
        let mut effective_proxy = if all_uris_bypassed {
            Some("none".to_string())
        } else {
            payload.proxy.clone()
        };
        let mut socks = match (payload.is_torrent, effective_proxy.as_deref()) {
            (false, proxy) => crate::socks_proxy::SocksRoute::parse(proxy)?,
            (true, _) => None,
        };
        if payload.is_torrent {
            if let Some(proxy) = effective_proxy
                .as_deref()
                .map(aria2_all_proxy_value)
                .transpose()?
                .flatten()
            {
                options.insert("all-proxy".to_string(), serde_json::json!(proxy));
            }
            if !matches!(
                crate::network::NetworkRoute::from_proxy(effective_proxy.as_deref()),
                crate::network::NetworkRoute::Direct
            ) {
                if let Some(no_proxy) = crate::network::aria2_no_proxy_value(&proxy_bypass) {
                    options.insert("no-proxy".to_string(), serde_json::json!(no_proxy));
                }
            }
        }
        options.insert(
            "dir".to_string(),
            serde_json::json!(resolved_dest.to_string_lossy().to_string()),
        );
        let safe_filename =
            crate::download_ownership::canonical_download_filename(&payload.filename);
        if !payload.is_torrent {
            options.insert("out".to_string(), serde_json::json!(&safe_filename));
        }
        let (
            transfer_uris,
            requested_connections,
            transfer_connections,
            credentials_allowed,
            expected_total_bytes,
        ) = if payload.is_torrent {
                // Torrent metadata acquisition credentials are never transfer
                // credentials. Torrent trackers and web seeds use their own
                // validated URI/options paths below.
                (Vec::new(), DOWNLOAD_CONNECTIONS_MIN, DOWNLOAD_CONNECTIONS_MIN, false, None)
            } else {
                let requested_uris = requested_non_torrent_uris;
                let requested_connections =
                    clamp_download_connections(payload.connections.unwrap_or(DOWNLOAD_CONNECTIONS_MIN));
                if let Err(error) = validate_aria2_transfer_network_policy(&requested_uris).await {
                    log::error!(
                        "aria2 admission [stage=network_policy id={} epoch={} host={} proxy_route={} uri_count={} requested_connections={} effective_connections=not_established error_class={} error_code={} elapsed_ms={}]",
                        id,
                        attempt_epoch,
                        error.host,
                        proxy_route_for_log(effective_proxy.as_deref()),
                        requested_uris.len(),
                        requested_connections,
                        network_error_class(&error.message),
                        transfer_preflight_error_code(&error.message),
                        admission_started.elapsed().as_millis()
                    );
                    return Err(error.message);
                }
                let prepared = match prepare_normal_transfer(
                    id,
                    attempt_epoch,
                    payload,
                    &fallback_flags,
                    &proxy_bypass,
                )
                .await
                {
                    Ok(prepared) => prepared,
                    Err(error) => {
                        log::error!(
                            "aria2 admission [stage=transfer_preflight id={} epoch={} host={} proxy_route={} requested_connections={} effective_connections=not_established error_class={} error_code={} elapsed_ms={}]",
                            id,
                            attempt_epoch,
                            requested_uris
                                .first()
                                .map(|uri| uri_host_for_log(uri))
                                .unwrap_or_else(|| "<unknown host>".to_string()),
                            proxy_route_for_log(effective_proxy.as_deref()),
                            requested_connections,
                            network_error_class(&error),
                            transfer_preflight_error_code(&error),
                            admission_started.elapsed().as_millis()
                        );
                        return Err(error);
                    }
                };
                // Re-evaluate bypass after redirect resolution so redirects to
                // `<local>` or `host:port` bypass targets never route through
                // `all-proxy` or the SOCKS5 bridge.
                let final_uris_bypassed = wildcard_bypass_all
                    || (!prepared.uris.is_empty()
                        && !proxy_bypass.trim().is_empty()
                        && prepared
                            .uris
                            .iter()
                            .all(|uri| crate::network::url_matches_proxy_bypass(uri, &proxy_bypass)));
                if final_uris_bypassed {
                    effective_proxy = Some("none".to_string());
                    socks = None;
                }
                if !matches!(
                    crate::network::NetworkRoute::from_proxy(effective_proxy.as_deref()),
                    crate::network::NetworkRoute::Direct
                ) {
                    if let Some(no_proxy) = crate::network::aria2_no_proxy_value(&proxy_bypass) {
                        options.insert("no-proxy".to_string(), serde_json::json!(no_proxy));
                    }
                }
                if let Some(route) = socks.take() {
                    if prepared.uris.iter().any(|uri| {
                        !reqwest::Url::parse(uri)
                            .is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
                    }) {
                        return Err("SOCKS5 supports direct HTTP and HTTPS file downloads only.".into());
                    }
                    state
                        .queue_manager
                        .aria2_socks_bridge
                        .get_or_try_init(crate::socks_proxy::Aria2SocksBridge::start)
                        .await?
                        .apply(&mut options, route)
                        .await?;
                } else if let Some(proxy) = effective_proxy
                    .as_deref()
                    .map(aria2_all_proxy_value)
                    .transpose()?
                    .flatten()
                {
                    options.insert("all-proxy".to_string(), serde_json::json!(proxy));
                }
                connection_options = Some(prepared.effective_connections);
                (
                    prepared.uris,
                    prepared.requested_connections,
                    prepared.effective_connections,
                    prepared.credentials_allowed,
                    prepared.expected_total_bytes,
                )
            };
        if should_apply_aria2_connection_options(payload) {
            apply_aria2_connection_options(&mut options, transfer_connections);
            let control_path = resolved_dest.join(format!("{safe_filename}.aria2"));
            let checkpoint_piece_length = normal_aria2_checkpoint_piece_length_at(&control_path).await;
            apply_aria2_piece_options(
                &mut options,
                crate::aria2_dynamic_split_supported(&self.app_handle),
                checkpoint_piece_length,
                expected_total_bytes,
            );
        }
        apply_aria2_normal_reliability_options(&mut options, payload, transfer_uris.len())?;
        apply_aria2_follow_options(&mut options, payload);
        apply_aria2_torrent_options(&mut options, payload)?;
        let mt = aria2_attempt_limit(payload.max_tries, transfer_connections);
        options.insert("max-tries".to_string(), serde_json::json!(mt.to_string()));
        options.insert(
            "retry-wait".to_string(),
            serde_json::json!(if mt > 1 { "1" } else { "2" }),
        );
        options.insert("connect-timeout".to_string(), serde_json::json!("20"));
        options.insert("timeout".to_string(), serde_json::json!("60"));
        options.insert("continue".to_string(), serde_json::json!("true"));
        options.insert("always-resume".to_string(), serde_json::json!("true"));
        options.insert("auto-file-renaming".to_string(), serde_json::json!("false"));
        if let Some(speed) = payload
            .speed_limit
            .as_deref()
            .and_then(normalize_download_speed_limit)
        {
            options.insert("max-download-limit".to_string(), serde_json::json!(speed));
        }
        if !payload.is_torrent {
            if credentials_allowed {
                apply_protocol_auth_options(&mut options, payload, &transfer_uris);
            }
            apply_checksum_options(&mut options, payload.checksum.as_deref());
        }
        if fallback_flags.ftp_pasv_fallback {
            options.insert("ftp-pasv".to_string(), serde_json::json!("false"));
        }
        if fallback_flags.browser_ua_fallback {
            options.insert(
                "user-agent".to_string(),
                serde_json::json!(ARIA2_BROWSER_FALLBACK_USER_AGENT),
            );
        } else if let Some(ua) = payload
            .user_agent
            .as_deref()
            .map(str::trim)
            .filter(|ua| !ua.is_empty())
        {
            options.insert("user-agent".to_string(), serde_json::json!(ua));
        }
        apply_aria2_header_options(&mut options, payload, credentials_allowed);
        let retry_strike = state.queue_manager.aria2_retry_strike(id).await;
        let transfer_host = transfer_uris
            .first()
            .map(|uri| uri_host_for_log(uri))
            .unwrap_or_else(|| "<torrent>".to_string());

        log::info!(
            "aria2 admission [stage=admission id={} epoch={} retry_strike={} host={} requested_connections={} effective_connections={} uri_count={} resolver_mode={} proxy_route={} elapsed_ms={}]",
            id,
            attempt_epoch,
            retry_strike,
            transfer_host,
            requested_connections,
            transfer_connections,
            transfer_uris.len(),
            aria2_resolver_route_for_log(payload),
            proxy_route_for_log(payload.proxy.as_deref()),
            admission_started.elapsed().as_millis()
        );

        let (method, params) = if payload.is_torrent {
            if let Some(path) = payload.torrent_path.as_deref() {
                let path = crate::torrent::validate_managed_torrent_path(
                    &self.app_handle,
                    id,
                    path,
                )?;
                let bytes = crate::torrent::read_bounded_torrent_bytes(&path)
                    .await
                    .map_err(|error| format!("could not read cached torrent metadata: {error}"))?;
                let (sanitized_bytes, embedded_web_seeds) =
                    crate::torrent::sanitize_torrent_bytes_for_aria2(&bytes)?;
                let metadata = crate::torrent::parse_for_transfer(
                    &sanitized_bytes,
                    payload.torrent_info_hash.as_deref(),
                )?;
                let embedded_web_seeds =
                    crate::filter_torrent_web_seed_destinations(&embedded_web_seeds).await?;
                let torrent_details = crate::torrent::torrent_details_from_bytes(&sanitized_bytes)?;
                validate_torrent_tracker_destinations(&torrent_details.trackers)?;
                options.insert(
                    "index-out".to_string(),
                    serde_json::json!(crate::torrent::aria2_index_outputs(&metadata, &payload.filename)),
                );
                let selected = crate::torrent::validate_selected_indices_for_files(
                    payload.torrent_file_indices.as_deref(),
                    &metadata.files,
                )?;
                if torrent_seeding_requested(payload) && !payload.torrent_check_integrity {
                    let control_path = metadata.aria2_control_path(&resolved_dest, &payload.filename);
                    if !control_path.exists() && crate::torrent::aria2_output_paths(
                            &metadata,
                            selected.as_deref(),
                            &payload.filename,
                        )
                        .iter()
                        .any(|rel| resolved_dest.join(rel).exists())
                    {
                        options.insert("check-integrity".to_string(), serde_json::json!("true"));
                        options.insert("bt-hash-check-seed".to_string(), serde_json::json!("true"));
                    }
                }
                let selected_for_aria2 = selected.or_else(|| {
                    (!metadata.padding_files.is_empty())
                        .then(|| metadata.files.iter().map(|file| file.index).collect())
                });
                if let Some(indices) = selected_for_aria2 {
                    options.insert(
                        "select-file".to_string(),
                        serde_json::json!(indices.iter().map(u32::to_string).collect::<Vec<_>>().join(",")),
                    );
                }
                let encoded = encode_aria2_torrent_payload(&sanitized_bytes);
                let fallback_web_seeds =
                    normalize_torrent_mirror_uris(payload.mirrors.as_deref())?;
                crate::validate_torrent_web_seed_destinations(&fallback_web_seeds).await?;
                let mut uris = embedded_web_seeds;
                uris.extend(fallback_web_seeds);
                uris.sort();
                uris.dedup();
                ("aria2.addTorrent", serde_json::json!([encoded, uris, options]))
            } else {
                let parsed = url::Url::parse(&payload.url)
                    .map_err(|_| "invalid magnet URI".to_string())?;
                if parsed.scheme() != "magnet" {
                    return Err("torrent transfer has no magnet URI or cached metadata".to_string());
                }
                let selected = crate::torrent::validate_selected_indices(
                    payload.torrent_file_indices.as_deref(),
                    usize::MAX,
                )?;
                if selected.is_some() {
                    return Err("magnet file selection requires resolved torrent metadata".to_string());
                }
                let magnet = crate::torrent::sanitize_magnet_uri_for_aria2(&payload.url)?;
                ("aria2.addUri", serde_json::json!([[magnet], options]))
            }
        } else {
            (
                "aria2.addUri",
                aria2_add_uri_params(transfer_uris, options),
            )
        };

        let lifecycle_current = state
            .queue_manager
            .is_aria2_control_epoch_current(id, attempt_epoch)
            .await
            && state.queue_manager.is_registered(id).await;
        if !lifecycle_current {
            log::info!(
                "aria2 admission [stage=admission id={} epoch={} retry_strike={} host={} requested_connections={} effective_connections={} result=stale_before_rpc elapsed_ms={}]",
                id,
                attempt_epoch,
                retry_strike,
                transfer_host,
                requested_connections,
                transfer_connections,
                admission_started.elapsed().as_millis()
            );
            return Err("aria2 admission canceled before RPC".to_string());
        }

        match self
            .add_transfer_rpc(&state, method, &params, &expected_gid)
            .await
        {
            Ok(result) => {
                let gid = result.as_str().unwrap_or("").to_string();
                if gid.is_empty() {
                    Err(format!("{method} returned an empty gid"))
                } else {
                    if let Some(effective) = connection_options {
                        state
                            .queue_manager
                            .set_aria2_connection_options(
                                id,
                                attempt_epoch,
                                effective,
                            )
                            .await;
                    }
                    log::info!(
                        "aria2 {} [stage=admission id={} gid={} epoch={} retry_strike={} elapsed_ms={} result=created]",
                        method,
                        id,
                        gid,
                        attempt_epoch,
                        retry_strike,
                        admission_started.elapsed().as_millis()
                    );
                    Ok(gid)
                }
            }
            Err(e) => {
                let error_code = aria2_error_code(&e)
                    .unwrap_or_else(|| network_error_class(&e).to_string());
                log::error!(
                    "aria2 admission [stage=admission id={} epoch={} method={} error_class={} error_code={} elapsed_ms={}]",
                    id,
                    attempt_epoch,
                    method,
                    network_error_class(&e),
                    error_code,
                    admission_started.elapsed().as_millis()
                );
                let safe_error = crate::redact_sensitive_text(&e);
                Err(format!("aria2 {method} failed: {safe_error}"))
            }
        }
    }

    async fn remove_uri(&self, gid: &str) -> Result<(), String> {
        let state = self.app_handle.state::<crate::AppState>();
        let result = crate::rpc_call(
            state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
            &state.aria2_secret,
            "aria2.forceRemove",
            serde_json::json!([gid]),
        )
        .await?;
        match result.as_str() {
            Some(returned_gid) if returned_gid == gid => {
                crate::wait_for_aria2_stopped(
                    state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
                    &state.aria2_secret,
                    gid,
                )
                .await
            }
            Some(returned_gid) => Err(format!(
                "aria2.forceRemove returned unexpected gid {returned_gid}, expected {gid}"
            )),
            None => Err("aria2.forceRemove returned a non-string result".to_string()),
        }
    }

    async fn set_download_speed_limit(
        &self,
        gid: &str,
        limit: Option<&str>,
    ) -> Result<(), String> {
        let state = self.app_handle.state::<crate::AppState>();
        let limit = limit.unwrap_or("0");
        let result = crate::rpc_call(
            state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
            &state.aria2_secret,
            "aria2.changeOption",
            serde_json::json!([gid, {"max-download-limit": limit}]),
        )
        .await
        .map_err(|error| format!("aria2 changeOption failed for gid {gid}: {error}"))?;
        match result.as_str() {
            Some("OK") => Ok(()),
            Some(value) => Err(format!(
                "aria2.changeOption returned unexpected result {value} for gid {gid}"
            )),
            None => Err("aria2.changeOption returned a non-string result".to_string()),
        }
    }

    async fn set_torrent_upload_limit(
        &self,
        gid: &str,
        limit: Option<&str>,
    ) -> Result<(), String> {
        let state = self.app_handle.state::<crate::AppState>();
        let limit = limit.unwrap_or("0");
        let result = crate::rpc_call(
            state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
            &state.aria2_secret,
            "aria2.changeOption",
            serde_json::json!([gid, {"max-upload-limit": limit}]),
        )
        .await
        .map_err(|error| format!("aria2 changeOption failed for gid {gid}: {error}"))?;
        match result.as_str() {
            Some("OK") => Ok(()),
            Some(value) => Err(format!(
                "aria2.changeOption returned unexpected result {value} for gid {gid}"
            )),
            None => Err("aria2.changeOption returned a non-string result".to_string()),
        }
    }

    async fn set_torrent_peer_options(
        &self,
        gid: &str,
        max_peers: u32,
        peer_speed_limit: &str,
    ) -> Result<(), String> {
        let state = self.app_handle.state::<crate::AppState>();
        let result = crate::rpc_call(
            state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
            &state.aria2_secret,
            "aria2.changeOption",
            serde_json::json!([gid, {
                "bt-max-peers": max_peers.to_string(),
                "bt-request-peer-speed-limit": peer_speed_limit,
            }]),
        )
        .await
        .map_err(|error| format!("aria2.changeOption failed for gid {gid}: {error}"))?;
        match result.as_str() {
            Some("OK") => Ok(()),
            Some(value) => Err(format!(
                "aria2.changeOption returned unexpected result {value} for gid {gid}"
            )),
            None => Err("aria2.changeOption returned a non-string result".to_string()),
        }
    }

    async fn pause_for_seed(
        &self,
        gid: &str,
    ) -> Result<Aria2SeedControlOutcome, String> {
        self.control_seed_rpc(gid, "aria2.forcePause").await
    }

    async fn resume_for_seed(
        &self,
        gid: &str,
    ) -> Result<Aria2SeedControlOutcome, String> {
        self.control_seed_rpc(gid, "aria2.unpause").await
    }

    async fn get_torrent_file_uris(&self, gid: &str) -> Result<Vec<(u32, Vec<String>)>, String> {
        let state = self.app_handle.state::<crate::AppState>();
        let result = crate::rpc_call(
            state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
            &state.aria2_secret,
            "aria2.getFiles",
            serde_json::json!([gid]),
        )
        .await
        .map_err(|error| format!("aria2.getFiles failed for gid {gid}: {}", crate::redact_sensitive_text(&error.to_string())))?;
        parse_aria2_torrent_file_uris(&result)
    }

    async fn change_torrent_uris(
        &self,
        gid: &str,
        file_index: u32,
        delete: &[String],
        add: &[String],
    ) -> Result<(), String> {
        let state = self.app_handle.state::<crate::AppState>();
        let result = crate::rpc_call(
            state.aria2_port.load(std::sync::atomic::Ordering::Relaxed),
            &state.aria2_secret,
            "aria2.changeUri",
            serde_json::json!([gid, file_index, delete, add]),
        )
        .await
        .map_err(|error| format!("aria2.changeUri failed for gid {gid}: {}", crate::redact_sensitive_text(&error.to_string())))?;
        match result.as_str() {
            Some("OK") => Ok(()),
            Some(value) => Err(format!("aria2.changeUri returned unexpected result {value}")),
            None => Err("aria2.changeUri returned a non-string result".to_string()),
        }
    }

    async fn recreate_uri(
        &self,
        id: &str,
        gid: &str,
        payload: &SpawnPayload,
    ) -> Result<Aria2RecreateOutcome, String> {
        let state = self.app_handle.state::<crate::AppState>();
        let port = state.aria2_port.load(std::sync::atomic::Ordering::Relaxed);
        let secret = &state.aria2_secret;

        let status = match crate::aria2_download_status(port, secret, gid).await {
            Ok(status) => Some(status),
            Err(error) if crate::aria2_gid_not_found(&error) => {
                log::warn!(
                    "aria2 connection recovery [{}]: gid {} is already absent; rebuilding from the saved payload",
                    id,
                    gid
                );
                None
            }
            Err(error) => return Err(error),
        };

        if let Some(status) = status {
            match status.as_str() {
                "complete" => return Ok(Aria2RecreateOutcome::Complete),
                "active" | "waiting" => {
                    let pause_result = crate::rpc_call(
                        port,
                        secret,
                        "aria2.forcePause",
                        serde_json::json!([gid]),
                    )
                    .await;
                    if let Err(error) = pause_result {
                        match crate::aria2_download_status(port, secret, gid).await {
                            Ok(status) if status == "paused" => {
                                log::warn!(
                                    "aria2 connection recovery [stage=recovery id={} gid={} operation=force_pause result=verified_paused error_class={} error_code={}]",
                                    id,
                                    gid,
                                    network_error_class(&error),
                                    diagnostic_error_code(&error)
                                );
                            }
                            Ok(status) if status == "complete" => {
                                return Ok(Aria2RecreateOutcome::Complete);
                            }
                            Ok(status)
                                if aria2_recovery_should_rebuild_after_pause_error(&status) =>
                            {
                                log::warn!(
                                    "aria2 connection recovery [stage=recovery id={} gid={} operation=force_pause result=gid_missing_rebuild error_class={} error_code={}]",
                                    id,
                                    gid,
                                    network_error_class(&error),
                                    diagnostic_error_code(&error)
                                );
                            }
                            Ok(status) => {
                                return Err(format!(
                                    "failed to pause aria2 gid {gid} before recreation: {error}; daemon reports {status}"
                                ));
                            }
                            Err(status_error) => {
                                return Err(format!(
                                    "failed to pause aria2 gid {gid} before recreation: {error}; status verification failed: {status_error}"
                                ));
                            }
                        }
                    }
                }
                "paused" => {}
                "removed" => {}
                other => {
                    return Err(format!(
                        "cannot recreate aria2 gid {gid} from daemon state {other}"
                    ));
                }
            }
        }

        let remove_result = crate::rpc_call(
            port,
            secret,
            "aria2.forceRemove",
            serde_json::json!([gid]),
        )
        .await;
        let remove_error = match remove_result {
            Ok(result) => crate::ensure_aria2_gid_result("forceRemove", gid, &result)
                .err()
                .map(|error| error.to_string()),
            Err(error) if crate::aria2_gid_not_found(&error) => None,
            Err(error) => Some(error.to_string()),
        };
        if let Some(error) = remove_error {
            match crate::aria2_download_status(port, secret, gid).await {
                Ok(status) if status == "complete" => {
                    return Ok(Aria2RecreateOutcome::Complete);
                }
                Ok(status) if status == "removed" => {}
                Ok(status) => {
                    return Err(format!(
                        "failed to remove aria2 gid {gid} before recreation: {error}; daemon reports {status}"
                    ));
                }
                Err(status_error) if crate::aria2_gid_not_found(&status_error) => {}
                Err(status_error) => {
                    return Err(format!(
                        "failed to remove aria2 gid {gid} before recreation: {error}; status verification failed: {status_error}"
                    ));
                }
            }
        }

        match self.add_uri(id, payload).await {
            Ok(new_gid) => Ok(Aria2RecreateOutcome::NewGid(new_gid)),
            Err(first_error) if is_retryable_aria2_error_for_payload(payload, &first_error) => {
                tokio::time::sleep(Duration::from_millis(500)).await;
                match self.add_uri(id, payload).await {
                    Ok(new_gid) => Ok(Aria2RecreateOutcome::NewGid(new_gid)),
                    Err(retry_error) => Ok(Aria2RecreateOutcome::Unavailable(retry_error)),
                }
            }
            Err(error) => Ok(Aria2RecreateOutcome::Unavailable(error)),
        }
    }

    async fn refresh_uri(&self, gid: &str) -> Result<Aria2RefreshOutcome, String> {
        let state = self.app_handle.state::<crate::AppState>();
        let port = state.aria2_port.load(std::sync::atomic::Ordering::Relaxed);
        let secret = &state.aria2_secret;
        let pause_error = match crate::rpc_call(
            port,
            secret,
            "aria2.forcePause",
            serde_json::json!([gid]),
        )
        .await
        {
            Ok(result) => crate::ensure_aria2_gid_result("forcePause", gid, &result)
                .err()
                .map(|error| error.to_string()),
            Err(error) => Some(format!("failed to refresh aria2 gid {gid}: {error}")),
        };

        if let Some(error) = pause_error {
            match crate::aria2_download_status(port, secret, gid).await {
                Ok(status) if status == "paused" => {
                    log::warn!(
                        "aria2 connection refresh: forcePause for gid {} failed after the daemon paused it; continuing with unpause",
                        gid
                    );
                }
                Ok(status) if status == "complete" => {
                    return Ok(Aria2RefreshOutcome::Complete);
                }
                Ok(status) => {
                    return Err(format!("{error}; aria2 gid {gid} is still {status}"));
                }
                Err(status_error) => {
                    return Err(format!(
                        "{error}; failed to verify aria2 gid {gid}: {status_error}"
                    ));
                }
            }
        }

        let unpause_error = match crate::rpc_call(
            port,
            secret,
            "aria2.unpause",
            serde_json::json!([gid]),
        )
        .await
        {
            Ok(result) => crate::ensure_aria2_gid_result("unpause", gid, &result)
                .err()
                .map(|error| error.to_string()),
            Err(error) => Some(format!("failed to refresh aria2 gid {gid}: {error}")),
        };

        let Some(error) = unpause_error else {
            return Ok(Aria2RefreshOutcome::Resumed);
        };
        let status = crate::aria2_download_status(port, secret, gid).await?;
        match status.as_str() {
            "active" | "waiting" => Ok(Aria2RefreshOutcome::Resumed),
            "paused" => Ok(Aria2RefreshOutcome::Paused),
            "complete" => Ok(Aria2RefreshOutcome::Complete),
            _ => Err(format!(
                "{error}; aria2 gid {gid} reports terminal or unknown state {status}"
            )),
        }
    }

    async fn run_media(
        &self,
        id: &str,
        payload: &SpawnPayload,
        lifecycle_generation: u64,
    ) -> Result<(), String> {
        let state = self.app_handle.state::<crate::AppState>();
        // Serialize registration with pause/remove/detach. If the queue
        // lifecycle was invalidated before this worker reached the
        // coordinator, do not create a late media registration that could
        // outlive the row's permit and ownership.
        let control_guard = state.queue_manager.acquire_aria2_control(id).await;
        if !state
            .queue_manager
            .is_registered_generation(id, lifecycle_generation)
            .await
        {
            drop(control_guard);
            return Err(crate::queue::MEDIA_RUN_CANCELLED.to_string());
        }
        let mut cancel_rx = state
            .download_coordinator
            .register_media(id.to_string(), lifecycle_generation)
            .await?;
        drop(control_guard);
        let outcome = if *cancel_rx.borrow() {
            Err(crate::queue::MEDIA_RUN_CANCELLED.to_string())
        } else if crate::usenet::is_nzb_reference(&payload.url) {
            crate::usenet::run(&self.app_handle, id, payload, lifecycle_generation, &mut cancel_rx).await
        } else {
            crate::start_media_download_internal(
                self.app_handle.clone(),
                id,
                lifecycle_generation,
                payload.url.clone(),
                payload.destination.clone(),
                payload.filename.clone(),
                payload.format_selector.clone(),
                payload.media_options.clone(),
                payload.is_live,
                payload.decryption_config.clone(),
                payload.connections,
                payload.cookie_source.clone(),
                payload.cookie_browser_profile.clone(),
                payload.cookie_file.clone(),
                payload.speed_limit.clone(),
                payload.username.clone(),
                payload.password.clone(),
                payload.headers.clone(),
                payload.cookies.clone(),
                payload.proxy.clone(),
                payload.user_agent.clone(),
                payload.max_tries,
                &mut cancel_rx,
            )
            .await
        };
        let terminal_outcome = match &outcome {
            Ok(_) => MediaTerminalOutcome::Completed,
            Err(error) if error == crate::queue::MEDIA_RUN_CANCELLED => {
                MediaTerminalOutcome::Cancelled
            }
            Err(_) => MediaTerminalOutcome::Failed,
        };
        {
            // Publish the exact terminal result before Finished acknowledges a
            // racing control operation. That command can then distinguish a
            // successful completion from a failed or cancelled media run.
            let _control_guard = state.queue_manager.acquire_aria2_control(id).await;
            if state
                .queue_manager
                .is_registered_generation(id, lifecycle_generation)
                .await
            {
                state
                    .queue_manager
                    .record_media_terminal_outcome(id, lifecycle_generation, terminal_outcome)
                    .await;
                if let Ok(path) = outcome.as_ref() {
                    state.queue_manager.media_completed_generations.lock().await
                        .insert(id.to_string(), lifecycle_generation);
                    state.queue_manager.persist_shutdown_completion_journal(id, lifecycle_generation);
                    if state.queue_manager.persist_completed_removal_payload(id).is_err() {
                        log::error!("could not persist media completion before removal acknowledgement [id={}]", id);
                    }
                    if !crate::usenet::is_nzb_reference(&payload.url) {
                        let mut owned_paths = vec![path.clone()];
                        if payload.media_options.as_ref().is_some_and(|opts| {
                            matches!(
                                opts.subtitle_mode,
                                crate::media_options::MediaSubtitleMode::Sidecar
                                    | crate::media_options::MediaSubtitleMode::Only
                            )
                        }) {
                            let is_sub_only = payload.media_options.as_ref().is_some_and(|opts| {
                                opts.subtitle_mode == crate::media_options::MediaSubtitleMode::Only
                            });
                            let requested_stem = is_sub_only
                                .then(|| {
                                    let canonical = crate::download_ownership::canonical_download_filename(
                                        &payload.filename,
                                    );
                                    std::path::Path::new(&canonical)
                                        .file_stem()
                                        .and_then(|s| s.to_str())
                                        .map(str::to_owned)
                                })
                                .flatten();
                            let effective_stem = requested_stem.as_deref().or_else(|| {
                                path.file_stem().and_then(|s| s.to_str())
                            });
                            if let (Some(parent), Some(stem)) = (path.parent(), effective_stem) {
                                let prefix = format!("{stem}.");
                                if let Ok(entries) = std::fs::read_dir(parent) {
                                    for entry in entries.flatten() {
                                        let candidate = entry.path();
                                        let Some(name) = candidate.file_name().and_then(|n| n.to_str()) else {
                                            continue;
                                        };
                                        let lower = name.to_ascii_lowercase();
                                        if name.starts_with(&prefix)
                                            && (lower.ends_with(".srt")
                                                || lower.ends_with(".vtt")
                                                || lower.ends_with(".ass")
                                                || lower.ends_with(".lrc"))
                                            && candidate.is_file()
                                            && candidate != *path
                                        {
                                            owned_paths.push(candidate);
                                        }
                                    }
                                }
                            }
                        }
                        let persist_result = if owned_paths.len() > 1 {
                            crate::download_ownership::set_owned_paths_with_primary(
                                &self.app_handle,
                                id,
                                path,
                                &owned_paths,
                            )
                        } else {
                            crate::download_ownership::set_primary_path(&self.app_handle, id, path)
                        };
                        if let Err(error) = persist_result {
                            log::error!("could not persist completed media path [id={}]: {}", id, error);
                        }
                    }
                }
            }
        }
        let shutdown_interrupted = matches!(
            &outcome,
            Err(error) if error == crate::queue::MEDIA_RUN_CANCELLED
        );
        let _ = state
            .download_coordinator
            .finish_media_with_shutdown_outcome(
                id.to_string(),
                lifecycle_generation,
                shutdown_interrupted,
            )
            .await;
        outcome.map(|_| ())
    }
}

#[derive(Debug, Clone, Default, Deserialize, TS)]
#[ts(export, export_to = "../../src/bindings/")]
pub struct EnqueueItem {
    pub id: String,
    pub queue_id: String,
    pub url: String,
    pub destination: String,
    pub filename: String,
    pub connections: Option<i32>,
    pub speed_limit: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub sftp_host_key_md: Option<String>,
    pub headers: Option<String>,
    pub checksum: Option<String>,
    pub cookies: Option<String>,
    pub mirrors: Option<String>,
    pub user_agent: Option<String>,
    pub max_tries: Option<i32>,
    #[serde(default)]
    #[ts(optional)]
    pub minimum_normal_download_speed_kib: Option<u32>,
    #[serde(default)]
    #[ts(optional)]
    pub retry_not_found_errors: Option<bool>,
    #[serde(default)]
    #[ts(optional)]
    pub adaptive_mirror_selection: Option<bool>,
    pub proxy: Option<String>,
    pub format_selector: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub media_options: Option<crate::media_options::MediaPostProcessOptions>,
    #[serde(default)]
    #[ts(optional)]
    pub is_live: Option<bool>,
    #[serde(default)]
    #[ts(optional)]
    pub decryption_config: Option<crate::media_options::MediaDecryptionConfig>,
    pub cookie_source: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub cookie_browser_profile: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub cookie_file: Option<String>,
    pub is_media: Option<bool>,
    #[serde(default)]
    #[ts(optional)]
    pub is_torrent: Option<bool>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_path: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_file_indices: Option<Vec<u32>>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_info_hash: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_seed_time: Option<f64>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_seed_ratio: Option<f64>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_seed_remaining: Option<f64>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_web_seeds: Option<Vec<crate::ipc::TorrentWebSeed>>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_upload_limit: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_max_peers: Option<u32>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_peer_speed_limit: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_check_integrity: Option<bool>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_trackers: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_exclude_trackers: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_tracker_connect_timeout: Option<u32>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_tracker_timeout: Option<u32>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_tracker_interval: Option<u32>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_stop_timeout: Option<u32>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_prioritize_piece: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_remove_unselected_file: Option<bool>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_encryption_policy: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_file_allocation: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_verify_only: Option<bool>,
    #[serde(default)]
    #[ts(optional)]
    pub torrent_verify_restore_status: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub lifecycle_generation: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub replace_existing_fingerprint: Option<String>,
}

impl EnqueueItem {
    pub fn strip_torrent_credentials(&mut self) {
        if self.is_torrent.unwrap_or(false) {
            self.username = None;
            self.password = None;
            self.headers = None;
            self.cookies = None;
            self.cookie_browser_profile = None;
            self.cookie_file = None;
        }
    }

    pub fn into_task(self) -> QueuedTask {
        let mut item = self;
        item.strip_torrent_credentials();
        let media = item.is_media.unwrap_or(false) || crate::usenet::is_nzb_reference(&item.url);
        let kind = if media {
            TaskKind::Media
        } else {
            TaskKind::Aria2
        };
        let id = item.id.clone();
        QueuedTask {
            id,
            queue_id: item.queue_id,
            kind,
            lifecycle_generation: item
                .lifecycle_generation
                .as_deref()
                .and_then(|generation| generation.parse().ok())
                .unwrap_or_default(),
            payload: SpawnPayload {
                url: item.url,
                destination: item.destination,
                filename: item.filename,
                connections: item.connections,
                speed_limit: item.speed_limit,
                username: item.username,
                password: item.password,
                sftp_host_key_md: item.sftp_host_key_md,
                headers: item.headers,
                checksum: item.checksum,
                cookies: item.cookies,
                mirrors: item.mirrors,
                user_agent: item.user_agent,
                max_tries: item.max_tries,
                minimum_normal_download_speed_kib: item
                    .minimum_normal_download_speed_kib
                    .unwrap_or_default(),
                retry_not_found_errors: item.retry_not_found_errors.unwrap_or(false),
                adaptive_mirror_selection: item.adaptive_mirror_selection.unwrap_or(false),
                proxy: item.proxy,
                format_selector: item.format_selector,
                media_options: item.media_options,
                is_live: item.is_live.unwrap_or(false),
                decryption_config: item.decryption_config,
                cookie_source: item.cookie_source,
                cookie_browser_profile: item.cookie_browser_profile,
                cookie_file: item.cookie_file,
                is_media: media,
                is_torrent: item.is_torrent.unwrap_or(false),
                torrent_path: item.torrent_path,
                torrent_info_hash: item.torrent_info_hash,
                torrent_file_indices: item.torrent_file_indices,
                torrent_seed_time: item.torrent_seed_remaining.or(item.torrent_seed_time),
                torrent_seed_ratio: item.torrent_seed_ratio,
                torrent_seed_remaining: item.torrent_seed_remaining,
                torrent_web_seeds: item.torrent_web_seeds,
                torrent_upload_limit: item.torrent_upload_limit,
                torrent_max_peers: item.torrent_max_peers,
                torrent_peer_speed_limit: item.torrent_peer_speed_limit,
                torrent_check_integrity: item.torrent_check_integrity.unwrap_or(false),
                torrent_trackers: item.torrent_trackers,
                torrent_exclude_trackers: item.torrent_exclude_trackers,
                torrent_tracker_connect_timeout: item.torrent_tracker_connect_timeout,
                torrent_tracker_timeout: item.torrent_tracker_timeout,
                torrent_tracker_interval: item.torrent_tracker_interval,
                torrent_stop_timeout: item.torrent_stop_timeout,
                torrent_prioritize_piece: item.torrent_prioritize_piece,
                torrent_remove_unselected_file: item
                    .torrent_remove_unselected_file
                    .unwrap_or(false),
                torrent_encryption_policy: item.torrent_encryption_policy,
                torrent_file_allocation: item.torrent_file_allocation,
                torrent_verify_only: item.torrent_verify_only.unwrap_or(false),
                torrent_verify_restore_status: item.torrent_verify_restore_status,
                torrent_verified_length: None,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestSpawner;

    #[async_trait::async_trait]
    impl SidecarSpawner for TestSpawner {
        async fn add_uri(&self, _id: &str, _payload: &SpawnPayload) -> Result<String, String> {
            Ok("test-gid".to_string())
        }

        async fn remove_uri(&self, _gid: &str) -> Result<(), String> {
            Ok(())
        }

        async fn run_media(
            &self,
            _id: &str,
            _payload: &SpawnPayload,
            _lifecycle_generation: u64,
        ) -> Result<(), String> {
            Ok(())
        }
    }

    struct BlockingSpawner {
        started: Arc<tokio::sync::Notify>,
        release: Arc<tokio::sync::Notify>,
    }

    struct UnavailableAria2Spawner {
        error: &'static str,
        add_uri_calls: AtomicUsize,
        gate_add_uri: bool,
        add_uri_started: Arc<tokio::sync::Notify>,
        release_add_uri: Arc<tokio::sync::Notify>,
    }

    impl UnavailableAria2Spawner {
        fn new(gate_add_uri: bool) -> Self {
            Self {
                add_uri_calls: AtomicUsize::new(0),
                gate_add_uri,
                error: "aria2 daemon is not ready",
                add_uri_started: Arc::new(tokio::sync::Notify::new()),
                release_add_uri: Arc::new(tokio::sync::Notify::new()),
            }
        }
    }

    #[async_trait::async_trait]
    impl SidecarSpawner for UnavailableAria2Spawner {
        async fn add_uri(&self, _id: &str, _payload: &SpawnPayload) -> Result<String, String> {
            self.add_uri_calls.fetch_add(1, Ordering::SeqCst);
            self.add_uri_started.notify_one();
            if self.gate_add_uri {
                self.release_add_uri.notified().await;
            }
            Err(self.error.to_string())
        }

        async fn remove_uri(&self, _gid: &str) -> Result<(), String> {
            Ok(())
        }

        async fn run_media(
            &self,
            _id: &str,
            _payload: &SpawnPayload,
            _lifecycle_generation: u64,
        ) -> Result<(), String> {
            Ok(())
        }
    }

    #[async_trait::async_trait]
    impl SidecarSpawner for BlockingSpawner {
        async fn add_uri(&self, _id: &str, _payload: &SpawnPayload) -> Result<String, String> {
            self.started.notify_one();
            self.release.notified().await;
            Ok("blocking-gid".to_string())
        }

        async fn remove_uri(&self, _gid: &str) -> Result<(), String> {
            Ok(())
        }

        async fn run_media(
            &self,
            _id: &str,
            _payload: &SpawnPayload,
            _lifecycle_generation: u64,
        ) -> Result<(), String> {
            Ok(())
        }
    }

    fn allocation_pending_epoch<R: tauri::Runtime>(
        manager: &QueueManager<R>,
        id: &str,
    ) -> Option<(u64, u64)> {
        manager
            .aria2_allocation_pending
            .try_lock()
            .ok()
            .and_then(|pending| pending.get(id).copied())
    }

    async fn enqueue_test_task<R: tauri::Runtime>(
        manager: &QueueManager<R>,
        id: &str,
        queue_id: &str,
        kind: TaskKind,
        generation: u64,
    ) {
        let previous_generation = manager
            .reserve_enqueue_generation(id, generation)
            .await
            .expect("test lifecycle reservation");
        manager
            .commit_reserved_enqueue(
                QueuedTask {
                    id: id.to_string(),
                    queue_id: queue_id.to_string(),
                    kind,
                    payload: SpawnPayload::default(),
                    lifecycle_generation: generation,
                },
                generation,
                previous_generation,
            )
            .await
            .expect("test task admission");
    }

    #[test]
    fn aria2_allocation_eligibility_matches_download_type_and_torrent_policy() {
        assert!(QueueManager::<tauri::Wry>::aria2_allocation_phase_eligible(
            &SpawnPayload::default()
        ));
        assert!(!QueueManager::<tauri::Wry>::aria2_allocation_phase_eligible(
            &SpawnPayload {
                is_media: true,
                ..SpawnPayload::default()
            }
        ));
        assert!(!QueueManager::<tauri::Wry>::aria2_allocation_phase_eligible(
            &SpawnPayload {
                is_torrent: true,
                torrent_file_allocation: Some("prealloc".to_string()),
                ..SpawnPayload::default()
            }
        ));
        assert!(!QueueManager::<tauri::Wry>::aria2_allocation_phase_eligible(
            &SpawnPayload {
                is_torrent: true,
                torrent_file_allocation: Some("none".to_string()),
                ..SpawnPayload::default()
            }
        ));
        assert!(!QueueManager::<tauri::Wry>::aria2_allocation_phase_eligible(
            &SpawnPayload {
                is_torrent: true,
                torrent_verify_only: true,
                ..SpawnPayload::default()
            }
        ));
    }

    #[tokio::test]
    async fn control_guard_can_be_released_for_a_media_terminal_ack() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            Arc::new(TestSpawner),
        ));
        let mut control = manager.acquire_aria2_control("media-control").await;
        control.release();

        let worker_manager = Arc::clone(&manager);
        tokio::time::timeout(Duration::from_secs(1), async move {
            let _worker_control = worker_manager
                .acquire_aria2_control("media-control")
                .await;
        })
        .await
        .expect("media terminal writer must acquire the released control lock");

        control.reacquire().await;
        drop(control);
    }

    #[tokio::test]
    async fn media_removal_completion_evidence_is_lifecycle_fenced() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        manager.reserve_enqueue_generation("media-removal", 7).await.unwrap();
        manager.media_completed_generations.lock().await.insert("media-removal".into(), 7);
        manager
            .record_media_terminal_outcome(
                "media-removal",
                7,
                MediaTerminalOutcome::Completed,
            )
            .await;
        assert!(manager.media_payload_completed("media-removal", 7).await);
        assert!(!manager.media_payload_completed("media-removal", 8).await);
        manager.release_registered_id_for_generation("media-removal", 6).await;
        assert!(manager.media_payload_completed("media-removal", 7).await);
        manager.release_registered_id_for_generation("media-removal", 7).await;
        assert!(manager.media_payload_completed("media-removal", 7).await);
        assert_eq!(
            manager
                .media_terminal_outcome("media-removal", 7)
                .await,
            Some(MediaTerminalOutcome::Completed)
        );

        let previous = manager
            .reserve_enqueue_generation("media-removal", 8)
            .await
            .unwrap();
        manager
            .commit_reserved_enqueue(
                QueuedTask {
                    id: "media-removal".to_string(),
                    queue_id: "main".to_string(),
                    kind: TaskKind::Media,
                    payload: SpawnPayload::default(),
                    lifecycle_generation: 8,
                },
                8,
                previous,
            )
            .await
            .unwrap();
        assert!(!manager.media_payload_completed("media-removal", 7).await);
        assert_eq!(
            manager
                .media_terminal_outcome("media-removal", 7)
                .await,
            None
        );
    }

    #[tokio::test]
    async fn expired_queue_dispatch_hold_cannot_be_renewed_and_stale_end_is_scoped() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));

        let first = manager.begin_queue_dispatch_hold("queue").await.unwrap();
        let second = manager.begin_queue_dispatch_hold("queue").await.unwrap();
        assert!(manager.end_queue_dispatch_hold("queue", &first).await);
        assert!(manager
            .active_queue_dispatch_holds()
            .await
            .contains("queue"));

        manager
            .queue_dispatch_holds
            .lock()
            .await
            .get_mut("queue")
            .unwrap()
            .insert(second.clone(), Instant::now() - Duration::from_secs(1));
        assert!(!manager.renew_queue_dispatch_hold("queue", &second).await);
        assert!(!manager
            .active_queue_dispatch_holds()
            .await
            .contains("queue"));
    }

    #[tokio::test]
    async fn hold_expiring_after_dispatch_eligibility_check_wakes_immediately() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));

        let token = manager.begin_queue_dispatch_hold("queue").await.unwrap();
        assert!(manager
            .active_queue_dispatch_holds()
            .await
            .contains("queue"));

        // Model expiry after admission observed the live hold but before the
        // dispatcher computes how long it should wait for the next lease.
        manager
            .queue_dispatch_holds
            .lock()
            .await
            .get_mut("queue")
            .unwrap()
            .insert(token, Instant::now() - Duration::from_millis(1));

        assert_eq!(
            manager.next_queue_dispatch_hold_delay().await,
            Some(Duration::ZERO),
            "an expired deadline must trigger another admission pass"
        );
        assert!(!manager
            .active_queue_dispatch_holds()
            .await
            .contains("queue"));
    }

    #[tokio::test]
    async fn explicit_allocation_telemetry_ends_without_payload_and_rejects_old_epoch() {
        let app = tauri::test::mock_builder()
            .manage(crate::Aria2DaemonGuard::new())
            .build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
        app.state::<crate::Aria2DaemonGuard>()
            .set_allocation_telemetry(&serde_json::json!({"firelinkAllocationTelemetry": true}));
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        manager.reserve_enqueue_generation("telemetry", 7).await.unwrap();
        let epoch = manager.next_aria2_control_epoch("telemetry").await;
        manager.begin_aria2_allocation("telemetry", epoch, 7, &SpawnPayload::default()).await;
        assert_eq!(allocation_pending_epoch(&manager, "telemetry"), None);
        manager.remember_gid("telemetry".into(), "telemetry-gid".into()).await;
        let observed = manager.aria2_gid_mapping("telemetry-gid").unwrap();
        manager.observe_aria2_allocation("telemetry-gid", &observed, true).await;
        manager.handle_aria2_download_start("telemetry-gid", 4096).await;
        manager.complete_aria2_allocation_for_gid("telemetry-gid", 4096).await;
        assert_eq!(allocation_pending_epoch(&manager, "telemetry"), Some((observed.epoch, 7)));
        manager.observe_aria2_allocation("telemetry-gid", &observed, false).await;
        assert_eq!(allocation_pending_epoch(&manager, "telemetry"), None);
        manager.next_aria2_control_epoch("telemetry").await;
        manager.observe_aria2_allocation("telemetry-gid", &observed, true).await;
        assert_eq!(allocation_pending_epoch(&manager, "telemetry"), None);
    }

    #[tokio::test]
    async fn aria2_recovery_hold_skips_aria2_but_admits_media() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 2, Arc::new(TestSpawner));
        enqueue_test_task(&manager, "aria2-held", "shared", TaskKind::Aria2, 1).await;
        enqueue_test_task(&manager, "media-ready", "shared", TaskKind::Media, 1).await;
        manager.set_aria2_dispatch_hold(true);

        let (permit, task, _, _, _, _handoff_guard) = manager
            .try_admit_next_task()
            .await
            .expect("Media remains eligible during an Aria2 recovery hold");
        assert_eq!(task.id, "media-ready");
        assert!(matches!(task.kind, TaskKind::Media));
        manager
            .release_queue_reservation_for_generation(&task.id, task.lifecycle_generation)
            .await;
        drop(permit);

        assert_eq!(manager.pending_order(None).await, ["aria2-held"]);
        assert!(manager.try_admit_next_task().await.is_none());
    }

    #[tokio::test]
    async fn aria2_hold_after_selection_restores_task_before_add_uri() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let spawner = Arc::new(UnavailableAria2Spawner::new(false));
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            spawner.clone(),
        ));
        enqueue_test_task(&manager, "selected-aria2", "main", TaskKind::Aria2, 4).await;
        enqueue_test_task(&manager, "queued-media", "main", TaskKind::Media, 4).await;
        let (
            permit,
            task,
            pending_index,
            previous_cursor,
            pending_ordinal,
            handoff_guard,
        ) = manager
            .try_admit_next_task()
            .await
            .expect("Aria2 task should be selected before recovery starts");

        manager.set_aria2_dispatch_hold(true);
        Arc::clone(&manager)
            .dispatch_one(
                permit,
                task,
                pending_index,
                previous_cursor,
                pending_ordinal,
                handoff_guard,
            )
            .await;

        assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 0);
        assert_eq!(
            manager.pending_order(None).await,
            ["selected-aria2", "queued-media"]
        );
        assert_eq!(manager.registered_lifecycle_generation("selected-aria2").await, Some(4));
        assert!(!manager.has_active_permit("selected-aria2").await);
        assert!(manager.queue_permit_ownership.lock().await.is_empty());
        assert_eq!(manager.available_permits(), 1);
        assert!(manager.aria2_dispatch_held());
    }

    #[tokio::test]
    async fn permanent_aria2_startup_failure_fails_task_without_holding_queue() {
        use tauri::Listener;

        let app = tauri::test::mock_builder()
            .manage(crate::Aria2DaemonGuard::new())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let events = Arc::new(StdMutex::new(Vec::<String>::new()));
        let captured = Arc::clone(&events);
        app.listen("download-state", move |event| {
            captured
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(event.payload().to_string());
        });

        let mut spawner = UnavailableAria2Spawner::new(false);
        // Include substrings ("aria2 did not become ready", "connection refused")
        // that must NOT trigger either recovery holding or preflight retries
        // once startup has permanently failed.
        spawner.error =
            "aria2 failed to start: aria2 did not become ready: connection refused";
        let spawner = Arc::new(spawner);
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            spawner.clone(),
        ));
        enqueue_test_task(&manager, "perm-fail", "main", TaskKind::Aria2, 9).await;
        let (permit, task, pending_index, previous_cursor, pending_ordinal, handoff_guard) =
            manager
                .try_admit_next_task()
                .await
                .expect("Aria2 task should be admitted");

        Arc::clone(&manager)
            .dispatch_one(
                permit,
                task,
                pending_index,
                previous_cursor,
                pending_ordinal,
                handoff_guard,
            )
            .await;

        assert_eq!(spawner.add_uri_calls.load(Ordering::SeqCst), 1);
        assert!(!manager.aria2_dispatch_held());
        assert!(manager.pending_order(None).await.is_empty());
        assert_eq!(manager.registered_lifecycle_generation("perm-fail").await, None);
        assert_eq!(manager.available_permits(), 1);
        let emitted = events.lock().unwrap_or_else(|error| error.into_inner());
        let failed: Vec<&String> = emitted
            .iter()
            .filter(|payload| payload.contains("\"status\":\"failed\""))
            .collect();
        assert_eq!(failed.len(), 1, "unexpected download-state events: {:?}", *emitted);
        assert!(failed[0].contains("aria2 failed to start:"));
    }

    #[tokio::test]
    async fn late_aria2_unavailable_error_after_recovery_does_not_wedge_hold() {
        let app = tauri::test::mock_builder()
            .manage(crate::Aria2DaemonGuard::new())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let spawner = Arc::new(UnavailableAria2Spawner::new(true));
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            spawner.clone(),
        ));
        enqueue_test_task(&manager, "late-timeout", "main", TaskKind::Aria2, 11).await;
        let (permit, task, pending_index, previous_cursor, pending_ordinal, handoff_guard) =
            manager
                .try_admit_next_task()
                .await
                .expect("Aria2 task should be admitted");

        let dispatch = tokio::spawn(Arc::clone(&manager).dispatch_one(
            permit,
            task,
            pending_index,
            previous_cursor,
            pending_ordinal,
            handoff_guard,
        ));
        tokio::time::timeout(Duration::from_secs(1), spawner.add_uri_started.notified())
            .await
            .expect("dispatch should reach add_uri");

        // Simulate the daemon coming up and WebSocket reconciliation completing
        // BEFORE the in-flight add_uri call returns its stale unavailability error.
        assert!(!manager.complete_aria2_daemon_recovery());
        spawner.release_add_uri.notify_one();
        tokio::time::timeout(Duration::from_secs(1), dispatch)
            .await
            .expect("dispatch should finish after add_uri returns")
            .expect("dispatch should not panic");

        // The task is restored to pending so it can run immediately on the live
        // daemon, and the stale error must NOT re-arm the recovery hold.
        assert!(!manager.aria2_dispatch_held());
        assert_eq!(manager.pending_order(None).await, ["late-timeout"]);
        let next = manager.try_admit_next_task().await;
        assert!(
            next.is_some(),
            "restored task must remain immediately admissible after recovery"
        );
    }

    #[tokio::test]
    async fn in_flight_aria2_unavailable_error_fails_when_startup_becomes_permanent() {
        use tauri::Listener;

        let app = tauri::test::mock_builder()
            .manage(crate::Aria2DaemonGuard::new())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let events = Arc::new(StdMutex::new(Vec::<String>::new()));
        let captured = Arc::clone(&events);
        app.listen("download-state", move |event| {
            captured
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(event.payload().to_string());
        });

        let spawner = Arc::new(UnavailableAria2Spawner::new(true));
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            spawner.clone(),
        ));
        enqueue_test_task(&manager, "boot-race", "main", TaskKind::Aria2, 12).await;
        let (permit, task, pending_index, previous_cursor, pending_ordinal, handoff_guard) =
            manager
                .try_admit_next_task()
                .await
                .expect("Aria2 task should be admitted");

        let dispatch = tokio::spawn(Arc::clone(&manager).dispatch_one(
            permit,
            task,
            pending_index,
            previous_cursor,
            pending_ordinal,
            handoff_guard,
        ));
        tokio::time::timeout(Duration::from_secs(1), spawner.add_uri_started.notified())
            .await
            .expect("dispatch should reach add_uri");

        app.state::<crate::Aria2DaemonGuard>()
            .mark_permanent_startup_failure(
                "aria2 exited before startup with token=secret".to_string(),
            );
        manager.mark_aria2_startup_permanently_failed();
        spawner.release_add_uri.notify_one();

        tokio::time::timeout(Duration::from_secs(1), dispatch)
            .await
            .expect("dispatch should finish after add_uri returns")
            .expect("dispatch should not panic");

        assert!(!manager.aria2_dispatch_held());
        assert!(manager.pending_order(None).await.is_empty());
        assert_eq!(manager.available_permits(), 1);
        let emitted = events.lock().unwrap_or_else(|error| error.into_inner());
        let failed: Vec<&String> = emitted
            .iter()
            .filter(|payload| payload.contains("\"status\":\"failed\""))
            .collect();
        assert_eq!(failed.len(), 1, "unexpected download-state events: {:?}", *emitted);
        assert!(failed[0].contains("aria2 failed to start: aria2 exited before startup with token=[redacted]"));
        assert!(!failed[0].contains("secret"));
    }

    #[test]
    fn media_shutdown_hold_is_orthogonal_to_aria2_daemon_recovery_hold() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));

        manager.set_aria2_media_shutdown_hold(true);
        assert!(manager.aria2_dispatch_held());
        assert!(!manager.aria2_daemon_recovery_held());
        // Completing Aria2 daemon recovery must not clear a media shutdown hold.
        assert!(!manager.complete_aria2_daemon_recovery());
        assert!(manager.aria2_dispatch_held());

        // Setting a daemon recovery hold while media recovery is active must
        // survive clearing the media shutdown hold.
        manager.set_aria2_dispatch_hold(true);
        manager.set_aria2_media_shutdown_hold(false);
        assert!(manager.aria2_dispatch_held());
        assert!(manager.aria2_daemon_recovery_held());

        assert!(manager.complete_aria2_daemon_recovery());
        assert!(!manager.aria2_dispatch_held());
    }

    #[tokio::test]
    async fn concurrent_same_queue_restores_keep_fifo_when_ordinals_share_snapshot_index() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 2, Arc::new(TestSpawner));
        for id in ["first", "second"] {
            enqueue_test_task(&manager, id, "main", TaskKind::Aria2, 7).await;
        }

        let (
            first_permit,
            first,
            first_index,
            first_cursor,
            first_ordinal,
            first_handoff,
        ) = manager
            .try_admit_next_task()
            .await
            .expect("first same-queue task should be selected");
        let (
            second_permit,
            second,
            second_index,
            second_cursor,
            second_ordinal,
            second_handoff,
        ) = manager
            .try_admit_next_task()
            .await
            .expect("second same-queue task should be selected concurrently");
        assert_eq!(first.id, "first");
        assert_eq!(second.id, "second");
        assert_eq!(first_index, second_index);
        assert!(first_ordinal < second_ordinal);

        // Restore in admission order, which makes two index-only insertions
        // put the later task ahead of the earlier task at the shared index.
        manager
            .restore_dispatch_task_to_pending(
                first_index,
                first_ordinal,
                first,
                first_cursor,
                Some(first_permit),
            )
            .await;
        drop(first_handoff);
        manager
            .restore_dispatch_task_to_pending(
                second_index,
                second_ordinal,
                second,
                second_cursor,
                Some(second_permit),
            )
            .await;
        drop(second_handoff);

        assert_eq!(manager.pending_order(Some("main")).await, ["first", "second"]);
        assert_eq!(manager.registered_lifecycle_generation("first").await, Some(7));
        assert_eq!(manager.registered_lifecycle_generation("second").await, Some(7));
        assert_eq!(manager.available_permits(), 2);
    }

    #[tokio::test]
    async fn pending_reorder_during_dispatch_is_preserved_when_task_is_restored() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        for id in ["selected", "second", "third"] {
            enqueue_test_task(&manager, id, "main", TaskKind::Aria2, 8).await;
        }

        let (permit, task, index, cursor, ordinal, handoff_guard) = manager
            .try_admit_next_task()
            .await
            .expect("first task should be selected for dispatch");
        let reordered = manager
            .move_many_in_queue_to(&["third".to_string()], "main", 0)
            .await;
        assert_eq!(reordered, ["third", "second"]);

        manager
            .restore_dispatch_task_to_pending(index, ordinal, task, cursor, Some(permit))
            .await;
        drop(handoff_guard);

        assert_eq!(manager.pending_order(Some("main")).await, ["selected", "third", "second"]);
    }

    #[tokio::test]
    async fn rejected_shutdown_restores_selected_task_and_dispatches_it() {
        let app = tauri::test::mock_builder()
            .manage(crate::Aria2DaemonGuard::new())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let guard = app.handle().state::<crate::Aria2DaemonGuard>();
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            Arc::new(TestSpawner),
        ));
        enqueue_test_task(&manager, "shutdown-held", "main", TaskKind::Aria2, 11).await;

        let (permit, task, pending_index, previous_cursor, pending_ordinal, handoff_guard) = manager
            .try_admit_next_task()
            .await
            .expect("task is admitted before shutdown starts");
        let shutdown_generation = guard.begin_shutdown().unwrap();
        manager.close_aria2_handoffs_for_shutdown();
        Arc::clone(&manager)
            .dispatch_one(
                permit,
                task,
                pending_index,
                previous_cursor,
                pending_ordinal,
                handoff_guard,
            )
            .await;

        assert_eq!(manager.pending_order(None).await, ["shutdown-held"]);
        assert_eq!(manager.registered_lifecycle_generation("shutdown-held").await, Some(11));
        assert!(!manager.has_active_permit("shutdown-held").await);
        assert!(manager.queue_permit_ownership.lock().await.is_empty());
        assert_eq!(manager.available_permits(), 1);
        assert_eq!(manager.aria2_gid_for_download("shutdown-held"), None);

        assert!(guard.begin_shutdown_recovery(shutdown_generation));
        assert!(guard.finish_shutdown_recovery(shutdown_generation));
        manager.wake_after_exit_rejected();
        let dispatcher = tokio::spawn(Arc::clone(&manager).run_dispatcher());
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if manager.aria2_gid_for_download("shutdown-held").as_deref()
                    == Some("test-gid")
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("rejected shutdown must redispatch the preserved task");

        assert!(manager.pending_order(None).await.is_empty());
        assert_eq!(manager.registered_lifecycle_generation("shutdown-held").await, Some(11));
        assert!(manager.has_active_permit("shutdown-held").await);
        assert_eq!(manager.available_permits(), 0);
        dispatcher.abort();
    }

    #[tokio::test]
    async fn preflight_backoff_stays_owned_and_does_not_restore_a_retired_attempt() {
        let app = tauri::test::mock_builder()
            .manage(crate::Aria2DaemonGuard::new())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let spawner = Arc::new(UnavailableAria2Spawner {
            error: "normal transfer preflight is retryable for example.com: timeout",
            ..UnavailableAria2Spawner::new(false)
        });
        let manager = Arc::new(QueueManager::test_new(app.handle().clone(), 1, spawner.clone()));
        let id = "delayed-preflight";
        enqueue_test_task(&manager, id, "main", TaskKind::Aria2, 13).await;
        let (permit, task, index, cursor, ordinal, handoff) = manager.try_admit_next_task().await.unwrap();
        let dispatch = tokio::spawn(Arc::clone(&manager).dispatch_one(
            permit, task, index, cursor, ordinal, handoff,
        ));
        tokio::time::timeout(Duration::from_secs(2), spawner.add_uri_started.notified()).await.unwrap();
        let control = manager.acquire_aria2_control(id).await;
        assert_eq!(manager.aria2_handoff_count.load(Ordering::Acquire), 1);
        assert!(manager.aria2_dispatch_inflight.lock().await.contains_key(id));
        manager.next_aria2_control_epoch(id).await;
        manager.release_permit_for_generation(id, 13).await;
        manager.release_registered_id_for_generation(id, 13).await;
        drop(control);
        tokio::time::timeout(Duration::from_secs(2), dispatch).await.unwrap().unwrap();
        assert!(manager.pending_order(None).await.is_empty());
        assert_eq!(manager.available_permits(), 1);
        assert_eq!(manager.aria2_handoff_count.load(Ordering::Acquire), 0);
        assert!(!manager.aria2_dispatch_inflight.lock().await.contains_key(id));
    }

    #[tokio::test]
    async fn shutdown_waits_for_gated_add_uri_dispatch_handoff_to_restore() {
        let app = tauri::test::mock_builder()
            .manage(crate::Aria2DaemonGuard::new())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let guard = app.handle().state::<crate::Aria2DaemonGuard>();
        let spawner = Arc::new(UnavailableAria2Spawner::new(true));
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            spawner.clone(),
        ));
        enqueue_test_task(&manager, "gated-shutdown", "main", TaskKind::Aria2, 13).await;
        let (permit, task, index, cursor, ordinal, handoff_guard) = manager
            .try_admit_next_task()
            .await
            .expect("task should be selected before shutdown begins");
        let dispatch = tokio::spawn(Arc::clone(&manager).dispatch_one(
            permit,
            task,
            index,
            cursor,
            ordinal,
            handoff_guard,
        ));

        tokio::time::timeout(Duration::from_secs(1), spawner.add_uri_started.notified())
            .await
            .expect("dispatch should reach the gated addUri call");
        let _shutdown_generation = guard.begin_shutdown().unwrap();
        manager.close_aria2_handoffs_for_shutdown();

        let waiting_manager = Arc::clone(&manager);
        let shutdown_waiter = tokio::spawn(async move {
            waiting_manager.wait_for_aria2_handoffs().await;
        });
        tokio::task::yield_now().await;
        assert_eq!(manager.aria2_handoff_count.load(Ordering::Acquire), 1);
        assert!(!shutdown_waiter.is_finished(), "shutdown must wait for addUri");

        spawner.release_add_uri.notify_one();
        tokio::time::timeout(Duration::from_secs(1), dispatch)
            .await
            .expect("dispatch should finish after addUri is released")
            .expect("dispatch task should not panic");
        tokio::time::timeout(Duration::from_secs(1), shutdown_waiter)
            .await
            .expect("shutdown handoff wait should drain")
            .expect("shutdown waiter should not panic");

        assert_eq!(manager.aria2_handoff_count.load(Ordering::Acquire), 0);
        assert_eq!(manager.pending_order(None).await, ["gated-shutdown"]);
        assert_eq!(manager.registered_lifecycle_generation("gated-shutdown").await, Some(13));
        assert_eq!(manager.available_permits(), 1);
    }

    #[tokio::test]
    async fn shutdown_closes_admission_and_wakes_resume_permit_waiters() {
        let app = tauri::test::mock_builder()
            .manage(crate::Aria2DaemonGuard::new())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let guard = app.handle().state::<crate::Aria2DaemonGuard>();
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            Arc::new(TestSpawner),
        ));
        enqueue_test_task(&manager, "permit-owner", "occupied", TaskKind::Aria2, 1).await;
        let (permit, task, _, _, _, handoff_guard) = manager
            .try_admit_next_task()
            .await
            .expect("active transfer should take the only permit");
        assert!(manager
            .park_aria2_permit_if_missing_for_queue(
                &task.id,
                &task.queue_id,
                task.lifecycle_generation,
                permit,
            )
            .await);
        drop(handoff_guard);
        manager
            .reserve_enqueue_generation("resume-waiter", 2)
            .await
            .expect("resume lifecycle registration");

        let resume_handoff = manager
            .try_begin_aria2_handoff()
            .expect("resume is accepted before shutdown");
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let resume_manager = Arc::clone(&manager);
        let resume_worker = tokio::spawn(async move {
            let _handoff = resume_handoff;
            let _ = started_tx.send(());
            let candidate = resume_manager
                .acquire_aria2_permit_candidate_for_queue(
                    "resume-waiter",
                    "resume-queue",
                    2,
                    0,
                )
                .await;
            if let Some(permit) = candidate {
                resume_manager
                    .park_aria2_permit_if_missing_for_queue(
                        "resume-waiter",
                        "resume-queue",
                        2,
                        permit,
                    )
                    .await
            } else {
                false
            }
        });
        started_rx.await.expect("resume worker started");
        tokio::task::yield_now().await;

        let shutdown_generation = guard.begin_shutdown().unwrap();
        assert!(manager.begin_torrent_move("late-move").await.is_err());
        assert!(!manager.has_torrent_moves());
        manager.close_aria2_handoffs_for_shutdown();
        let waiting_manager = Arc::clone(&manager);
        let shutdown_drain = tokio::spawn(async move {
            waiting_manager.wait_for_aria2_handoffs().await
        });
        manager.release_permit("permit-owner").await;

        let acquired = tokio::time::timeout(Duration::from_secs(1), resume_worker)
            .await
            .expect("shutdown notification should release the waiting resume")
            .expect("resume worker should not panic");
        assert!(!acquired, "a closing handoff gate must reject the permit");
        assert!(!manager.has_active_permit("resume-waiter").await);
        assert!(!manager
            .queue_permit_ownership
            .lock()
            .await
            .contains_key("resume-waiter"));
        assert!(tokio::time::timeout(Duration::from_secs(1), shutdown_drain)
            .await
            .expect("shutdown should drain the canceled resume")
            .expect("shutdown waiter should not panic"));
        assert_eq!(manager.aria2_handoff_count.load(Ordering::Acquire), 0);
        assert!(manager.try_begin_aria2_handoff().is_none());

        assert!(guard.begin_shutdown_recovery(shutdown_generation));
        assert!(guard.finish_shutdown_recovery(shutdown_generation));
        manager.wake_after_exit_rejected();
        let reopened = manager
            .try_begin_aria2_handoff()
            .expect("rejected shutdown should reopen handoff admission");
        drop(reopened);
    }

    #[tokio::test]
    async fn unavailable_add_uri_requeues_selected_task_without_terminal_failure() {
        use tauri::Listener;

        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let spawner = Arc::new(UnavailableAria2Spawner::new(true));
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            spawner.clone(),
        ));
        let failures = Arc::new(AtomicUsize::new(0));
        let observed_failures = Arc::clone(&failures);
        let listener = app.handle().listen("download-state", move |event| {
            if let Ok(payload) = serde_json::from_str::<serde_json::Value>(event.payload()) {
                if payload.get("id").and_then(serde_json::Value::as_str)
                    == Some("unavailable-aria2")
                    && payload.get("status").and_then(serde_json::Value::as_str)
                        == Some("failed")
                {
                    observed_failures.fetch_add(1, Ordering::SeqCst);
                }
            }
        });
        enqueue_test_task(
            &manager,
            "unavailable-aria2",
            "main",
            TaskKind::Aria2,
            9,
        )
        .await;

        let dispatcher = tokio::spawn(Arc::clone(&manager).run_dispatcher());
        tokio::time::timeout(Duration::from_secs(1), spawner.add_uri_started.notified())
            .await
            .expect("selected task should reach addUri");
        manager.set_aria2_dispatch_hold(true);
        spawner.release_add_uri.notify_one();

        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if spawner.add_uri_calls.load(Ordering::SeqCst) == 1
                    && manager.aria2_dispatch_held()
                    && manager.pending_order(None).await == ["unavailable-aria2"]
                    && !manager.has_active_permit("unavailable-aria2").await
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("unavailable Aria2 task should return to pending under the recovery hold");

        assert_eq!(manager.registered_lifecycle_generation("unavailable-aria2").await, Some(9));
        assert_eq!(manager.available_permits(), 1);
        assert!(manager.queue_permit_ownership.lock().await.is_empty());
        assert!(manager.aria2_dispatch_inflight.lock().await.is_empty());
        assert_eq!(allocation_pending_epoch(&manager, "unavailable-aria2"), None);
        assert_eq!(failures.load(Ordering::SeqCst), 0);

        dispatcher.abort();
        app.handle().unlisten(listener);
    }

    #[tokio::test]
    async fn restore_dispatch_task_keeps_active_permit_until_pending_and_semaphore_are_restored() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let spawner = Arc::new(UnavailableAria2Spawner::new(false));
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            spawner,
        ));
        enqueue_test_task(&manager, "restore-order", "main", TaskKind::Aria2, 5).await;

        let (permit, task, pending_index, previous_cursor, pending_ordinal, handoff_guard) =
            manager
                .try_admit_next_task()
                .await
                .expect("queued task should be admitted");
        manager
            .activate_admitted_permit("restore-order", 5, permit)
            .await
            .expect("admitted permit should activate");
        assert!(manager.has_active_permit("restore-order").await);
        assert_eq!(manager.available_permits(), 0);

        // Hold `pending` so restore_dispatch_task_to_pending pauses right before
        // reinserting the task. While blocked there, the task must not appear
        // permit-free while the semaphore slot is still unreleased.
        let pending_guard = manager.pending.lock().await;
        let restore_manager = Arc::clone(&manager);
        let restore = tokio::spawn(async move {
            let restored = restore_manager
                .restore_dispatch_task_to_pending(
                    pending_index,
                    pending_ordinal,
                    task,
                    previous_cursor,
                    None,
                )
                .await;
            drop(handoff_guard);
            restored
        });

        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        assert!(
            manager.has_active_permit("restore-order").await,
            "active_permits must not be cleared before pending and semaphore slot are restored"
        );
        assert!(
            manager
                .queue_permit_ownership
                .lock()
                .await
                .contains_key("restore-order"),
            "queue_permit_ownership must remain intact while restore is blocked on pending"
        );
        drop(pending_guard);

        assert!(restore.await.expect("restore task should complete"));
        assert!(!manager.has_active_permit("restore-order").await);
        assert_eq!(manager.available_permits(), 1);
        assert!(manager.queue_permit_ownership.lock().await.is_empty());
        assert_eq!(manager.pending_order(None).await, ["restore-order"]);
    }

    #[tokio::test]
    async fn restore_dispatch_task_with_unparked_permit_respects_pending_removal_and_ownership_order() {
        let root = tempfile::TempDir::new().expect("temporary database directory");
        let database = crate::db::init_at_path(root.path()).expect("initialized database");
        let app = tauri::test::mock_builder()
            .manage(database)
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let spawner = Arc::new(UnavailableAria2Spawner::new(false));
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            spawner,
        ));
        enqueue_test_task(&manager, "restore-unparked", "main", TaskKind::Aria2, 7).await;

        let (permit, task, pending_index, previous_cursor, pending_ordinal, handoff_guard) =
            manager
                .try_admit_next_task()
                .await
                .expect("queued task should be admitted");
        assert_eq!(manager.available_permits(), 0);
        assert!(manager
            .queue_permit_ownership
            .lock()
            .await
            .contains_key("restore-unparked"));

        // Hold admission_gate, record a removal job while restore is waiting on it,
        // and verify restore observes removal_requested after acquiring admission_gate.
        let gate = manager.admission_gate.lock().await;
        let restore_manager = Arc::clone(&manager);
        let restore = tokio::spawn(async move {
            let restored = restore_manager
                .restore_dispatch_task_to_pending(
                    pending_index,
                    pending_ordinal,
                    task,
                    previous_cursor,
                    Some(permit),
                )
                .await;
            drop(handoff_guard);
            restored
        });
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        {
            let db = app.handle().state::<crate::db::DbState>();
            let connection = db.lock().expect("database lock");
            connection
                .execute(
                    "INSERT INTO download_removal_jobs (id, data) VALUES (?1, '{}')",
                    rusqlite::params!["restore-unparked"],
                )
                .expect("removal job row");
        }
        drop(gate);

        assert!(
            !restore.await.expect("restore task should complete"),
            "task marked for removal while waiting on admission_gate must not be reinserted"
        );
        assert_eq!(manager.available_permits(), 1);
        assert!(manager.queue_permit_ownership.lock().await.is_empty());
        assert!(manager.pending_order(None).await.is_empty());

        // Also verify unparked restore holds ownership and permit until pending is updated.
        enqueue_test_task(&manager, "restore-unparked-ok", "main", TaskKind::Aria2, 8).await;
        let (permit, task, pending_index, previous_cursor, pending_ordinal, handoff_guard) =
            manager
                .try_admit_next_task()
                .await
                .expect("second queued task should be admitted");
        let pending_guard = manager.pending.lock().await;
        let restore_manager = Arc::clone(&manager);
        let restore = tokio::spawn(async move {
            let restored = restore_manager
                .restore_dispatch_task_to_pending(
                    pending_index,
                    pending_ordinal,
                    task,
                    previous_cursor,
                    Some(permit),
                )
                .await;
            drop(handoff_guard);
            restored
        });
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        assert_eq!(manager.available_permits(), 0);
        assert!(manager
            .queue_permit_ownership
            .lock()
            .await
            .contains_key("restore-unparked-ok"));
        drop(pending_guard);
        assert!(restore.await.expect("unparked restore should complete"));
        assert_eq!(manager.available_permits(), 1);
        assert!(manager.queue_permit_ownership.lock().await.is_empty());
        assert_eq!(manager.pending_order(None).await, ["restore-unparked-ok"]);
    }

    #[tokio::test]
    async fn allocation_stays_pending_while_async_add_uri_is_in_flight() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let started = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            Arc::new(BlockingSpawner {
                started: Arc::clone(&started),
                release: Arc::clone(&release),
            }),
        ));
        let previous_generation = manager
            .reserve_enqueue_generation("allocation", 7)
            .await
            .expect("lifecycle reservation");
        manager
            .commit_reserved_enqueue(
                QueuedTask {
                    id: "allocation".to_string(),
                    queue_id: "main".to_string(),
                    kind: TaskKind::Aria2,
                    payload: SpawnPayload::default(),
                    lifecycle_generation: 7,
                },
                7,
                previous_generation,
            )
            .await
            .expect("queued task");

        let dispatcher = tokio::spawn(Arc::clone(&manager).run_dispatcher());
        tokio::time::timeout(Duration::from_secs(1), started.notified())
            .await
            .expect("addUri should begin");
        assert_eq!(allocation_pending_epoch(&manager, "allocation"), Some((1, 7)));

        release.notify_one();
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if manager.aria2_gid_for_download("allocation").as_deref() == Some("blocking-gid") {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("async addUri should install its GID");
        manager.handle_aria2_download_start("blocking-gid", 1).await;
        assert_eq!(allocation_pending_epoch(&manager, "allocation"), None);
        dispatcher.abort();
    }

    #[tokio::test]
    async fn enqueue_finalizer_failure_removes_pending_task_before_dispatch() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        let id = "finalizer-failure";
        let generation = 3;
        let previous_generation = manager
            .reserve_enqueue_generation(id, generation)
            .await
            .expect("lifecycle reservation");

        let error = manager
            .commit_reserved_enqueue_with_finalizer(
                QueuedTask {
                    id: id.to_string(),
                    queue_id: "main".to_string(),
                    kind: TaskKind::Aria2,
                    payload: SpawnPayload::default(),
                    lifecycle_generation: generation,
                },
                generation,
                previous_generation,
                || async { Err("journal commit failed".to_string()) },
            )
            .await
            .expect_err("a failed finalizer must reject admission");

        assert_eq!(error, "journal commit failed");
        assert!(manager.pending_order(None).await.is_empty());
        assert_eq!(manager.registered_lifecycle_generation(id).await, None);
        assert!(!manager.is_registered(id).await);
    }

    #[tokio::test]
    async fn rejected_enqueue_preserves_shutdown_completion_from_an_earlier_rejected_exit() {
        let root = tempfile::TempDir::new().expect("temporary database directory");
        let database = crate::db::init_at_path(root.path()).expect("initialized database");
        {
            let mut connection = database.lock().expect("database lock");
            connection
                .execute(
                    "INSERT INTO downloads (id, status, queue_id, data)
                     VALUES (?1, 'downloading', 'main', ?2)",
                    rusqlite::params![
                        "shutdown-journal-rollback",
                        r#"{"id":"shutdown-journal-rollback","status":"downloading","queueId":"main"}"#
                    ],
                )
                .expect("active download row");
            crate::db::record_shutdown_terminal(&mut connection, "shutdown-journal-rollback", 41)
                .expect("prior shutdown completion journal");
        }

        let app = tauri::test::mock_builder()
            .manage(database)
            .manage(crate::Aria2DaemonGuard::new())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let guard = app.handle().state::<crate::Aria2DaemonGuard>();
        let earlier_generation = guard.begin_shutdown().unwrap();
        assert!(guard.begin_shutdown_recovery(earlier_generation));
        assert!(guard.finish_shutdown_recovery(earlier_generation));

        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        let generation = 42;
        let previous_generation = manager
            .reserve_enqueue_generation("shutdown-journal-rollback", generation)
            .await
            .expect("new lifecycle reservation");
        let _later_generation = guard.begin_shutdown().expect("a later exit starts before commit");
        let error = manager
            .commit_reserved_enqueue(
                QueuedTask {
                    id: "shutdown-journal-rollback".to_string(),
                    queue_id: "main".to_string(),
                    kind: TaskKind::Aria2,
                    payload: SpawnPayload::default(),
                    lifecycle_generation: generation,
                },
                generation,
                previous_generation,
            )
            .await
            .expect_err("shutdown must reject the new admission");
        assert_eq!(error, "Firelink is preparing to exit");
        drop(guard);
        drop(manager);

        {
            let database = app.handle().state::<crate::db::DbState>();
            let connection = database.lock().expect("database lock");
            let journal_generation: String = connection
                .query_row(
                    "SELECT lifecycle_generation FROM shutdown_terminal_journal WHERE id = ?1",
                    rusqlite::params!["shutdown-journal-rollback"],
                    |row| row.get(0),
                )
                .expect("prior journal must remain until enqueue admission succeeds");
            assert_eq!(journal_generation, "41");
        }
        drop(app);

        let restarted = crate::db::init_at_path(root.path()).expect("restart recovery");
        let connection = restarted.lock().expect("database lock");
        let rows = crate::db::load_downloads(&connection).expect("recovered downloads");
        let row: serde_json::Value = serde_json::from_str(&rows[0]).expect("download row JSON");
        assert_eq!(row["status"], "completed");
        let remaining_entries: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM shutdown_terminal_journal",
                [],
                |row| row.get(0),
            )
            .expect("journal count");
        assert_eq!(remaining_entries, 0);
    }

    #[tokio::test]
    async fn shutdown_during_enqueue_finalizer_preserves_prior_completion_journal() {
        let root = tempfile::TempDir::new().expect("temporary database directory");
        let database = crate::db::init_at_path(root.path()).expect("initialized database");
        {
            let mut connection = database.lock().expect("database lock");
            connection
                .execute(
                    "INSERT INTO downloads (id, status, queue_id, data)
                     VALUES (?1, 'downloading', 'main', ?2)",
                    rusqlite::params![
                        "shutdown-during-finalizer",
                        r#"{"id":"shutdown-during-finalizer","status":"downloading","queueId":"main"}"#
                    ],
                )
                .expect("active download row");
            crate::db::record_shutdown_terminal(&mut connection, "shutdown-during-finalizer", 41)
                .expect("prior shutdown completion journal");
        }

        let app = tauri::test::mock_builder()
            .manage(database)
            .manage(crate::Aria2DaemonGuard::new())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let guard = app.handle().state::<crate::Aria2DaemonGuard>();
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            Arc::new(TestSpawner),
        ));
        let id = "shutdown-during-finalizer".to_string();
        let generation = 42;
        let previous_generation = manager
            .reserve_enqueue_generation(&id, generation)
            .await
            .expect("new lifecycle reservation");
        let finalizer_started = Arc::new(tokio::sync::Notify::new());
        let release_finalizer = Arc::new(tokio::sync::Notify::new());
        let started = Arc::clone(&finalizer_started);
        let release = Arc::clone(&release_finalizer);
        let commit_manager = Arc::clone(&manager);
        let commit_id = id.clone();
        let commit = tokio::spawn(async move {
            commit_manager
                .commit_reserved_enqueue_with_finalizer(
                    QueuedTask {
                        id: commit_id,
                        queue_id: "main".to_string(),
                        kind: TaskKind::Aria2,
                        payload: SpawnPayload::default(),
                        lifecycle_generation: generation,
                    },
                    generation,
                    previous_generation,
                    move || async move {
                        started.notify_one();
                        release.notified().await;
                        Ok(())
                    },
                )
                .await
        });

        tokio::time::timeout(Duration::from_secs(1), finalizer_started.notified())
            .await
            .expect("durable finalizer should start");
        let _shutdown_generation = guard.begin_shutdown().expect("shutdown begins during finalization");
        release_finalizer.notify_one();
        let error = tokio::time::timeout(Duration::from_secs(1), commit)
            .await
            .expect("enqueue admission should finish")
            .expect("enqueue task should not panic")
            .expect_err("shutdown must reject the in-flight admission");
        assert_eq!(error, "Firelink is preparing to exit");
        assert!(manager.pending_order(None).await.is_empty());
        assert!(!manager.is_registered(&id).await);

        drop(guard);
        drop(manager);
        {
            let database = app.handle().state::<crate::db::DbState>();
            let connection = database.lock().expect("database lock");
            let journal_generation: String = connection
                .query_row(
                    "SELECT lifecycle_generation FROM shutdown_terminal_journal WHERE id = ?1",
                    rusqlite::params![id],
                    |row| row.get(0),
                )
                .expect("prior journal must remain until enqueue admission succeeds");
            assert_eq!(journal_generation, "41");
        }
        drop(app);

        let restarted = crate::db::init_at_path(root.path()).expect("restart recovery");
        let connection = restarted.lock().expect("database lock");
        let rows = crate::db::load_downloads(&connection).expect("recovered downloads");
        let row: serde_json::Value = serde_json::from_str(&rows[0]).expect("download row JSON");
        assert_eq!(row["status"], "completed");
        let remaining_entries: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM shutdown_terminal_journal",
                [],
                |row| row.get(0),
            )
            .expect("journal count");
        assert_eq!(remaining_entries, 0);
    }

    #[tokio::test]
    async fn enqueue_cancellation_during_finalizer_rejects_admission() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            Arc::new(TestSpawner),
        ));
        let started = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let finalizer_started = Arc::clone(&started);
        let finalizer_release = Arc::clone(&release);
        let id = "finalizer-cancelled".to_string();
        let generation = 4;
        let previous_generation = manager
            .reserve_enqueue_generation(&id, generation)
            .await
            .expect("lifecycle reservation");

        let commit_manager = Arc::clone(&manager);
        let commit_id = id.clone();
        let commit = tokio::spawn(async move {
            commit_manager
                .commit_reserved_enqueue_with_finalizer(
                    QueuedTask {
                        id: commit_id,
                        queue_id: "main".to_string(),
                        kind: TaskKind::Aria2,
                        payload: SpawnPayload::default(),
                        lifecycle_generation: generation,
                        },
                        generation,
                        previous_generation,
                        {
                        move || async move {
                            finalizer_started.notify_one();
                            finalizer_release.notified().await;
                            Ok(())
                        }
                    },
                )
                .await
        });

        tokio::time::timeout(Duration::from_secs(1), started.notified())
            .await
            .expect("finalizer should begin");
        manager.cancel_enqueue_generation(&id, generation).await;
        release.notify_one();

        let error = tokio::time::timeout(Duration::from_secs(1), commit)
            .await
            .expect("enqueue should finish")
            .expect("enqueue task should not panic")
            .expect_err("cancellation must reject the in-flight admission");
        assert_eq!(
            error,
            "Download enqueue was superseded by a newer user action"
        );
        assert!(manager.pending_order(None).await.is_empty());
        assert!(!manager.is_registered(&id).await);
    }

    #[tokio::test]
    async fn download_start_before_gid_registration_is_buffered_and_consumed() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        let epoch = manager.next_aria2_control_epoch("buffered-start").await;
        manager
            .begin_aria2_allocation(
                "buffered-start",
                epoch,
                9,
                &SpawnPayload::default(),
            )
            .await;
        manager.handle_aria2_download_start("early-gid", 1).await;
        assert!(manager
            .pending_download_starts
            .lock()
            .await
            .contains("early-gid"));

        manager
            .remember_gid("buffered-start".to_string(), "early-gid".to_string())
            .await;
        assert_eq!(allocation_pending_epoch(&manager, "buffered-start"), None);
        assert!(!manager
            .pending_download_starts
            .lock()
            .await
            .contains("early-gid"));
    }

    #[tokio::test]
    async fn allocation_fallback_and_stale_epochs_cannot_clear_a_new_lifecycle() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        let first_epoch = manager.next_aria2_control_epoch("stale-allocation").await;
        manager
            .begin_aria2_allocation(
                "stale-allocation",
                first_epoch,
                10,
                &SpawnPayload::default(),
            )
            .await;
        let second_epoch = manager.next_aria2_control_epoch("stale-allocation").await;
        manager
            .begin_aria2_allocation(
                "stale-allocation",
                second_epoch,
                11,
                &SpawnPayload::default(),
            )
            .await;
        manager
            .clear_aria2_allocation_for_epoch("stale-allocation", first_epoch)
            .await;
        manager
            .clear_aria2_allocation_for_lifecycle_generation("stale-allocation", 10)
            .await;
        assert_eq!(
            allocation_pending_epoch(&manager, "stale-allocation"),
            Some((second_epoch, 11))
        );

        manager
            .remember_gid("stale-allocation".to_string(), "fallback-gid".to_string())
            .await;
        manager
            .handle_aria2_download_start("fallback-gid", 0)
            .await;
        assert_eq!(
            allocation_pending_epoch(&manager, "stale-allocation"),
            Some((second_epoch, 11))
        );
        manager
            .complete_aria2_allocation_for_gid("fallback-gid", 0)
            .await;
        assert_eq!(
            allocation_pending_epoch(&manager, "stale-allocation"),
            Some((second_epoch, 11))
        );
        manager
            .complete_aria2_allocation_for_gid("fallback-gid", 1)
            .await;
        assert_eq!(allocation_pending_epoch(&manager, "stale-allocation"), None);

        manager
            .begin_aria2_allocation(
                "stale-allocation",
                second_epoch,
                11,
                &SpawnPayload::default(),
            )
            .await;
        manager.handle_aria2_download_start("fallback-gid", 1).await;
        assert_eq!(allocation_pending_epoch(&manager, "stale-allocation"), None);
    }

    #[tokio::test]
    async fn ignored_gid_start_markers_cannot_clear_a_new_lifecycle() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        let old_epoch = manager.next_aria2_control_epoch("ignored-start").await;
        manager
            .begin_aria2_allocation(
                "ignored-start",
                old_epoch,
                20,
                &SpawnPayload::default(),
            )
            .await;
        manager
            .remember_gid("ignored-start".to_string(), "reused-gid".to_string())
            .await;
        manager.forget_aria2_gid("ignored-start").await;

        manager.handle_aria2_download_start("reused-gid", 1).await;
        assert!(!manager
            .pending_download_starts
            .lock()
            .await
            .contains("reused-gid"));

        let new_epoch = manager.next_aria2_control_epoch("ignored-start").await;
        manager
            .begin_aria2_allocation(
                "ignored-start",
                new_epoch,
                21,
                &SpawnPayload::default(),
            )
            .await;
        manager
            .remember_gid("ignored-start".to_string(), "new-gid".to_string())
            .await;
        assert_eq!(
            allocation_pending_epoch(&manager, "ignored-start"),
            Some((new_epoch, 21))
        );
        manager.handle_aria2_download_start("new-gid", 1).await;
        assert_eq!(allocation_pending_epoch(&manager, "ignored-start"), None);
    }

    #[tokio::test]
    async fn allocation_is_cleared_by_terminal_reconciliation_and_cancellation() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        let epoch = manager.next_aria2_control_epoch("terminal-allocation").await;
        manager
            .begin_aria2_allocation(
                "terminal-allocation",
                epoch,
                12,
                &SpawnPayload::default(),
            )
            .await;
        manager
            .apply_completion("terminal-allocation", PendingOutcome::Error("disk full".to_string()))
            .await;
        assert_eq!(allocation_pending_epoch(&manager, "terminal-allocation"), None);

        let next_epoch = manager.next_aria2_control_epoch("terminal-allocation").await;
        manager
            .begin_aria2_allocation(
                "terminal-allocation",
                next_epoch,
                13,
                &SpawnPayload::default(),
            )
            .await;
        manager.clear_aria2_allocation("terminal-allocation").await;
        assert_eq!(allocation_pending_epoch(&manager, "terminal-allocation"), None);
    }

    struct SeedSpawner;

    #[async_trait::async_trait]
    impl SidecarSpawner for SeedSpawner {
        async fn add_uri(&self, id: &str, _payload: &SpawnPayload) -> Result<String, String> {
            Ok(format!("gid-{id}"))
        }

        async fn remove_uri(&self, _gid: &str) -> Result<(), String> {
            Ok(())
        }

        async fn pause_for_seed(&self, _gid: &str) -> Result<Aria2SeedControlOutcome, String> {
            Ok(Aria2SeedControlOutcome::Paused)
        }

        async fn resume_for_seed(&self, _gid: &str) -> Result<Aria2SeedControlOutcome, String> {
            Ok(Aria2SeedControlOutcome::Resumed)
        }

        async fn run_media(
            &self,
            _id: &str,
            _payload: &SpawnPayload,
            _lifecycle_generation: u64,
        ) -> Result<(), String> {
            Ok(())
        }
    }

    struct AmbiguousResumeSeedSpawner {
        resume_calls: Arc<AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl SidecarSpawner for AmbiguousResumeSeedSpawner {
        async fn add_uri(&self, id: &str, _payload: &SpawnPayload) -> Result<String, String> {
            Ok(format!("gid-{id}"))
        }

        async fn remove_uri(&self, _gid: &str) -> Result<(), String> {
            Ok(())
        }

        async fn pause_for_seed(&self, _gid: &str) -> Result<Aria2SeedControlOutcome, String> {
            Ok(Aria2SeedControlOutcome::Paused)
        }

        async fn resume_for_seed(&self, _gid: &str) -> Result<Aria2SeedControlOutcome, String> {
            if self.resume_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                Err("seed resume status verification unavailable".to_string())
            } else {
                Ok(Aria2SeedControlOutcome::Resumed)
            }
        }

        async fn run_media(
            &self,
            _id: &str,
            _payload: &SpawnPayload,
            _lifecycle_generation: u64,
        ) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn aria2_connection_options_enable_requested_ranges_for_small_release_assets() {
        let mut options = serde_json::Map::new();

        apply_aria2_connection_options(&mut options, 16);

        assert_eq!(options.get("split"), Some(&serde_json::json!("16")));
        assert_eq!(
            options.get("max-connection-per-server"),
            Some(&serde_json::json!("16"))
        );
        assert_eq!(
            options.get("min-split-size"),
            Some(&serde_json::json!("1M"))
        );
        assert_eq!(
            options.get("stream-piece-selector"),
            Some(&serde_json::json!("default"))
        );
    }

    #[test]
    fn normal_reliability_options_are_bounded_and_do_not_apply_to_torrents() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            minimum_normal_download_speed_kib: 64,
            adaptive_mirror_selection: true,
            ..SpawnPayload::default()
        };
        apply_aria2_normal_reliability_options(&mut options, &payload, 2).unwrap();
        assert_eq!(
            options.get("lowest-speed-limit"),
            Some(&serde_json::json!("64K"))
        );
        assert_eq!(
            options.get("uri-selector"),
            Some(&serde_json::json!("adaptive"))
        );

        options.clear();
        apply_aria2_normal_reliability_options(
            &mut options,
            &SpawnPayload {
                minimum_normal_download_speed_kib: 64,
                adaptive_mirror_selection: false,
                ..SpawnPayload::default()
            },
            2,
        )
        .unwrap();
        assert_eq!(
            options.get("uri-selector"),
            Some(&serde_json::json!("feedback"))
        );

        options.clear();
        apply_aria2_normal_reliability_options(&mut options, &payload, 1).unwrap();
        assert!(!options.contains_key("uri-selector"));

        options.clear();
        apply_aria2_normal_reliability_options(
            &mut options,
            &SpawnPayload {
                is_torrent: true,
                minimum_normal_download_speed_kib: 64,
                adaptive_mirror_selection: true,
                ..SpawnPayload::default()
            },
            2,
        )
        .unwrap();
        assert!(options.is_empty());
        assert!(normalize_minimum_normal_download_speed_kib(
            MAX_MINIMUM_NORMAL_DOWNLOAD_SPEED_KIB + 1
        )
        .is_err());
    }

    #[test]
    fn resolver_state_events_are_typed_and_redacted() {
        let event = DownloadStateEvent::failed(
            "dns-event",
            "aria2 error code 19: Name resolution failed for https://example.test/file?token=secret",
        );
        assert_eq!(event.error_kind, Some(crate::ipc::DownloadErrorKind::NameResolution));
        assert!(event.error.as_deref().is_some_and(|error| {
            error.contains("[redacted]") && !error.contains("token=secret")
        }));

        let retry = DownloadStateEvent::retrying_with_resolver_fallback(
            "dns-event",
            "aria2 error code 19: Name resolution failed",
        );
        assert_eq!(retry.error_kind, Some(crate::ipc::DownloadErrorKind::NameResolution));
        assert_eq!(retry.resolver_fallback, Some(true));
    }

    #[test]
    fn torrent_payloads_do_not_use_generic_connection_options() {
        let torrent = SpawnPayload {
            is_torrent: true,
            connections: Some(16),
            ..Default::default()
        };
        let normal = SpawnPayload {
            is_torrent: false,
            connections: Some(16),
            ..Default::default()
        };
        let mut torrent_options = serde_json::Map::new();
        if should_apply_aria2_connection_options(&torrent) {
            apply_aria2_connection_options(&mut torrent_options, 16);
        }
        assert!(!torrent_options.contains_key("split"));
        assert!(!torrent_options.contains_key("max-connection-per-server"));

        let mut normal_options = serde_json::Map::new();
        if should_apply_aria2_connection_options(&normal) {
            apply_aria2_connection_options(&mut normal_options, 16);
        }
        assert_eq!(normal_options.get("split"), Some(&serde_json::json!("16")));
        assert_eq!(normal_options.get("max-connection-per-server"), Some(&serde_json::json!("16")));
    }

    #[test]
    fn torrent_payloads_do_not_emit_generic_headers_or_cookies() {
        let payload = SpawnPayload {
            is_torrent: true,
            headers: Some("User-Agent: browser\nAuthorization: secret".to_string()),
            cookies: Some("session=secret".to_string()),
            ..Default::default()
        };
        let mut options = serde_json::Map::new();

        apply_aria2_header_options(&mut options, &payload, false);

        assert!(!options.contains_key("header"));
    }

    #[test]
    fn torrent_enqueue_items_strip_generic_credentials_before_task_creation() {
        let mut item = EnqueueItem {
            is_torrent: Some(true),
            username: Some("browser-user".to_string()),
            password: Some("secret".to_string()),
            headers: Some("Authorization: secret".to_string()),
            cookies: Some("session=secret".to_string()),
            ..Default::default()
        };

        item.strip_torrent_credentials();
        let task = item.into_task();

        assert!(task.payload.username.is_none());
        assert!(task.payload.password.is_none());
        assert!(task.payload.headers.is_none());
        assert!(task.payload.cookies.is_none());
    }

    #[test]
    fn nzb_reference_uses_the_cancellable_runner_in_the_selected_queue() {
        let task = EnqueueItem {
            id: "2ef5660b-8924-4aa5-800a-7997926a3b60".into(),
            queue_id: "scheduled".into(),
            url: "firelink-nzb://2ef5660b-8924-4aa5-800a-7997926a3b60".into(),
            lifecycle_generation: Some("3".into()),
            ..Default::default()
        }.into_task();
        assert!(matches!(task.kind, TaskKind::Media));
        assert_eq!(task.lifecycle_generation, 3);
        assert_eq!(task.queue_id, "scheduled");
    }

    #[test]
    fn media_enqueue_preserves_browser_cookie_profile_in_spawn_payload() {
        let task = EnqueueItem {
            is_media: Some(true),
            cookie_source: Some("opera".to_string()),
            cookie_browser_profile: Some(
                r"C:\Users\Nima\AppData\Roaming\Opera Software\Opera GX Stable".to_string(),
            ),
            ..Default::default()
        }
        .into_task();

        assert!(matches!(task.kind, TaskKind::Media));
        assert_eq!(task.payload.cookie_source.as_deref(), Some("opera"));
        assert_eq!(
            task.payload.cookie_browser_profile.as_deref(),
            Some(r"C:\Users\Nima\AppData\Roaming\Opera Software\Opera GX Stable")
        );
    }

    #[test]
    fn torrent_network_and_storage_settings_are_normalized_at_the_boundary() {
        assert_eq!(
            normalize_torrent_bind_address(Some(" 2001:db8::1 ")).unwrap(),
            Some("2001:db8::1".to_string())
        );
        assert_eq!(normalize_torrent_bind_address(Some(" ")).unwrap(), None);
        assert!(normalize_torrent_bind_address(Some("localhost")).is_err());
        assert!(normalize_torrent_bind_address(Some("127.0.0.1\n--bad")).is_err());

        assert_eq!(normalize_aria2_disk_cache(None).unwrap(), "64M");
        assert_eq!(normalize_aria2_disk_cache(Some(" 256m ")).unwrap(), "256M");
        assert_eq!(normalize_aria2_disk_cache(Some("1024K")).unwrap(), "1024K");
        assert_eq!(normalize_aria2_disk_cache(Some("0")).unwrap(), "0");
        assert!(normalize_aria2_disk_cache(Some("1025M")).is_err());
        assert!(normalize_aria2_disk_cache(Some("16")).is_err());

        assert_eq!(normalize_torrent_file_allocation(None).unwrap(), "none");
        assert_eq!(normalize_torrent_file_allocation(Some(" none ")).unwrap(), "none");
        assert!(normalize_torrent_file_allocation(Some("truncate")).is_err());
    }

    #[test]
    fn torrent_verification_evidence_requires_matching_lengths_but_accepts_empty_data() {
        assert_eq!(
            QueueManager::<tauri::Wry>::complete_torrent_verification_length(
                Some("complete"),
                false,
                Some(0),
                Some(0),
            ),
            Some(0)
        );
        assert_eq!(
            QueueManager::<tauri::Wry>::complete_torrent_verification_length(
                Some("complete"),
                false,
                Some(100),
                Some(99),
            ),
            None
        );
        assert_eq!(
            QueueManager::<tauri::Wry>::complete_torrent_verification_length(
                Some("complete"),
                true,
                Some(100),
                Some(100),
            ),
            None
        );
    }

    #[test]
    fn torrent_options_disable_seeding_when_no_policy_is_saved() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert_eq!(options.get("seed-time"), Some(&serde_json::json!("0")));
        assert!(!options.contains_key("max-upload-limit"));
        assert_eq!(
            options.get("bt-force-encryption"),
            Some(&serde_json::json!("false"))
        );
        assert_eq!(
            options.get("bt-require-crypto"),
            Some(&serde_json::json!("false"))
        );
        assert_eq!(
            options.get("bt-min-crypto-level"),
            Some(&serde_json::json!("plain"))
        );
    }

    #[test]
    fn direct_magnet_parent_detection_requires_a_metadata_file() {
        let parent = serde_json::json!({
            "status": "complete",
            "followedBy": ["0123456789abcdef"],
            "files": [{"path": "[METADATA]firelink-torrent-runtime"}],
        });
        assert!(aria2_magnet_parent_has_metadata_file(&parent));
        assert!(!aria2_magnet_parent_has_payload_file(&parent));
        assert_eq!(
            aria2_magnet_followed_gids(&parent, "fedcba9876543210"),
            vec!["0123456789abcdef".to_string()]
        );

        let malformed = serde_json::json!({
            "followedBy": [
                "not-a-gid",
                "0123456789abcdef",
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef1"
            ],
            "files": [{"path": "payload.bin"}],
        });
        assert!(!aria2_magnet_parent_has_metadata_file(&malformed));
        assert!(aria2_magnet_parent_has_payload_file(&malformed));
        assert_eq!(
            aria2_magnet_followed_gids(&malformed, "parent"),
            vec!["0123456789abcdef".to_string()]
        );

        let final_payload = serde_json::json!({
            "status": "complete",
            "files": [{"path": "/downloads/payload.bin"}],
        });
        assert!(aria2_magnet_parent_has_payload_file(&final_payload));
    }

    #[tokio::test]
    async fn direct_magnet_control_status_cannot_treat_parent_as_payload() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        let id = "direct-magnet-control";
        let gid = "0123456789abcdef";
        let payload = SpawnPayload {
            url: "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567"
                .to_string(),
            is_torrent: true,
            ..Default::default()
        };
        assert!(is_direct_magnet_payload(&payload));
        manager.aria2_payloads.lock().await.insert(
            id.to_string(),
            payload,
        );
        manager.remember_gid(id.to_string(), gid.to_string()).await;

        assert_eq!(manager.aria2_gid_for_download(id).as_deref(), Some(gid));
        assert!(
            manager
                .aria2_direct_magnet_needs_child_handoff(id, gid)
                .await
        );

        manager
            .aria2_magnet_payload_gids
            .lock()
            .await
            .insert(
                id.to_string(),
                Aria2GidMapping {
                    id: id.to_string(),
                    epoch: 0,
                    owner_revision: manager
                        .aria2_gid_mapping(gid)
                        .expect("mapped GID")
                        .owner_revision,
                },
            );
        assert!(!manager
            .aria2_direct_magnet_needs_child_handoff(id, gid)
            .await);
    }

    #[test]
    fn normal_torrent_options_make_metadata_and_following_policy_explicit() {
        let mut options = serde_json::Map::new();
        apply_aria2_torrent_options(
            &mut options,
            &SpawnPayload {
                is_torrent: true,
                ..Default::default()
            },
        )
        .unwrap();

        assert_eq!(
            options.get("bt-metadata-only"),
            Some(&serde_json::json!("false"))
        );
        assert_eq!(
            options.get("bt-save-metadata"),
            Some(&serde_json::json!("false"))
        );
        assert_eq!(
            options.get("follow-torrent"),
            Some(&serde_json::json!("false"))
        );
        assert!(!options.contains_key("async-dns"));

        let mut proxied_options = serde_json::Map::new();
        apply_aria2_torrent_options(
            &mut proxied_options,
            &SpawnPayload {
                is_torrent: true,
                proxy: Some("http://127.0.0.1:8080".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!proxied_options.contains_key("async-dns"));
    }

    #[test]
    fn generic_aria2_downloads_disable_followed_child_gids() {
        let mut options = serde_json::Map::new();
        apply_aria2_follow_options(&mut options, &SpawnPayload::default());

        assert_eq!(
            options.get("follow-torrent"),
            Some(&serde_json::json!("false"))
        );
        assert_eq!(
            options.get("follow-metalink"),
            Some(&serde_json::json!("false"))
        );
    }

    #[test]
    fn explicit_torrent_downloads_do_not_override_follow_policy() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            ..Default::default()
        };

        apply_aria2_follow_options(&mut options, &payload);

        assert!(!options.contains_key("follow-torrent"));
        assert!(!options.contains_key("follow-metalink"));
    }

    #[test]
    fn torrent_encryption_policy_maps_to_one_consistent_aria2_policy() {
        let cases = [
            (
                Some("require-crypto"),
                ("false", "true", "plain"),
            ),
            (
                Some("force-encryption"),
                ("true", "true", "arc4"),
            ),
            (None, ("false", "false", "plain")),
        ];

        for (policy, expected) in cases {
            let mut options = serde_json::Map::new();
            let payload = SpawnPayload {
                is_torrent: true,
                torrent_encryption_policy: policy.map(str::to_string),
                ..Default::default()
            };

            apply_aria2_torrent_options(&mut options, &payload).unwrap();

            assert_eq!(
                options.get("bt-force-encryption"),
                Some(&serde_json::json!(expected.0))
            );
            assert_eq!(
                options.get("bt-require-crypto"),
                Some(&serde_json::json!(expected.1))
            );
            assert_eq!(
                options.get("bt-min-crypto-level"),
                Some(&serde_json::json!(expected.2))
            );
        }
    }

    #[test]
    fn torrent_encryption_policy_rejects_unknown_values() {
        assert_eq!(normalize_torrent_encryption_policy(None).unwrap(), None);
        assert_eq!(
            normalize_torrent_encryption_policy(Some(" disabled ")).unwrap(),
            None
        );
        assert_eq!(
            normalize_torrent_encryption_policy(Some("require-crypto")).unwrap(),
            Some("require-crypto".to_string())
        );
        assert!(normalize_torrent_encryption_policy(Some("arc4")).is_err());
        assert!(normalize_torrent_encryption_policy(Some("true")).is_err());
    }

    #[test]
    fn torrent_encryption_policy_is_not_applied_to_non_torrent_payloads() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            torrent_encryption_policy: Some("force-encryption".to_string()),
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert!(!options.contains_key("bt-force-encryption"));
        assert!(!options.contains_key("bt-require-crypto"));
        assert!(!options.contains_key("bt-min-crypto-level"));
    }

    #[test]
    fn torrent_options_preserve_seed_policy_and_upload_limit() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_seed_time: Some(30.0),
            torrent_seed_ratio: Some(1.5),
            torrent_upload_limit: Some("2 MiB/s".to_string()),
            torrent_max_peers: Some(120),
            torrent_peer_speed_limit: Some("2M".to_string()),
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert_eq!(options.get("seed-time"), Some(&serde_json::json!("30")));
        assert_eq!(options.get("seed-ratio"), Some(&serde_json::json!("1.5")));
        assert_eq!(
            options.get("max-upload-limit"),
            Some(&serde_json::json!("2M"))
        );
        assert_eq!(
            options.get("bt-max-peers"),
            Some(&serde_json::json!("120"))
        );
        assert_eq!(
            options.get("bt-request-peer-speed-limit"),
            Some(&serde_json::json!("2M"))
        );
        assert!(torrent_seeding_requested(&payload));
    }

    #[test]
    fn torrent_options_support_ratio_only_seeding_without_disabling_seed_time() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_seed_ratio: Some(1.5),
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert!(!options.contains_key("seed-time"));
        assert_eq!(options.get("seed-ratio"), Some(&serde_json::json!("1.5")));
        assert!(torrent_seeding_requested(&payload));
    }

    #[test]
    fn torrent_integrity_check_does_not_enter_seeding_without_a_seed_policy() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_check_integrity: true,
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert_eq!(options.get("check-integrity"), Some(&serde_json::json!("true")));
        assert_eq!(
            options.get("bt-hash-check-seed"),
            Some(&serde_json::json!("false"))
        );
        assert_eq!(
            options.get("bt-seed-unverified"),
            Some(&serde_json::json!("false"))
        );
    }

    #[test]
    fn torrent_verification_uses_hash_only_options_and_ignores_transfer_policy() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_verify_only: true,
            torrent_trackers: Some("https://tracker.example/announce".to_string()),
            torrent_seed_ratio: Some(1.0),
            torrent_file_allocation: Some("none".to_string()),
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert_eq!(options.get("check-integrity"), Some(&serde_json::json!("true")));
        assert_eq!(options.get("hash-check-only"), Some(&serde_json::json!("true")));
        assert_eq!(options.get("seed-time"), Some(&serde_json::json!("0")));
        assert_eq!(options.get("seed-ratio"), Some(&serde_json::json!("0")));
        assert!(!options.contains_key("bt-tracker"));
        assert!(!options.contains_key("file-allocation"));
    }

    #[test]
    fn torrent_seeding_does_not_force_check_integrity_without_explicit_flag() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_seed_ratio: Some(1.0),
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert!(!options.contains_key("check-integrity"));
        assert!(!options.contains_key("bt-hash-check-seed"));
        assert_eq!(
            options.get("bt-seed-unverified"),
            Some(&serde_json::json!("false"))
        );

        let mut checked_options = serde_json::Map::new();
        let checked_payload = SpawnPayload {
            is_torrent: true,
            torrent_seed_ratio: Some(1.0),
            torrent_check_integrity: true,
            ..Default::default()
        };
        apply_aria2_torrent_options(&mut checked_options, &checked_payload).unwrap();
        assert_eq!(checked_options.get("check-integrity"), Some(&serde_json::json!("true")));
        assert_eq!(
            checked_options.get("bt-hash-check-seed"),
            Some(&serde_json::json!("true"))
        );
    }

    #[test]
    fn queued_torrent_rejects_different_metadata_at_dispatch() {
        let original = b"d4:infod6:lengthi5e4:name4:testee";
        let changed = b"d4:infod6:lengthi6e4:name4:testee";
        let hash = crate::torrent::parse_torrent_bytes(original).unwrap().info_hash;
        let task = EnqueueItem {
            is_torrent: Some(true),
            torrent_info_hash: Some(hash),
            ..Default::default()
        }.into_task();
        let expected = task.payload.torrent_info_hash.as_deref();
        assert!(crate::torrent::parse_for_transfer(original, expected).is_ok());
        assert!(crate::torrent::parse_for_transfer(changed, expected).is_err());
    }

    #[test]
    fn torrent_seed_time_only_sets_unlimited_seed_ratio() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_seed_time: Some(60.0),
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert_eq!(options.get("seed-time"), Some(&serde_json::json!("60")));
        assert_eq!(options.get("seed-ratio"), Some(&serde_json::json!("0.0")));
    }

    #[test]
    fn torrent_integrity_options_are_not_emitted_when_disabled_or_non_torrent() {
        for payload in [
            SpawnPayload::default(),
            SpawnPayload {
                is_torrent: true,
                ..Default::default()
            },
        ] {
            let mut options = serde_json::Map::new();
            apply_aria2_torrent_options(&mut options, &payload).unwrap();
            assert!(!options.contains_key("check-integrity"));
            assert!(!options.contains_key("bt-hash-check-seed"));
            assert!(!options.contains_key("bt-seed-unverified"));
        }
    }

    #[test]
    fn enqueue_item_deserializes_integrity_policy_from_frontend_payload() {
        let item: EnqueueItem = serde_json::from_value(serde_json::json!({
            "id": "torrent-integrity",
            "queue_id": "main",
            "url": "magnet:?xt=urn:btih:0123456789012345678901234567890123456789",
            "destination": "/tmp/downloads",
            "filename": "payload",
            "is_media": false,
            "is_torrent": true,
            "torrent_check_integrity": true
        }))
        .expect("frontend enqueue payload should deserialize");

        assert!(item.into_task().payload.torrent_check_integrity);
    }

    #[test]
    fn enqueue_item_preserves_torrent_encryption_policy() {
        let item: EnqueueItem = serde_json::from_value(serde_json::json!({
            "id": "torrent-encryption",
            "queue_id": "main",
            "url": "magnet:?xt=urn:btih:0123456789012345678901234567890123456789",
            "destination": "/tmp/downloads",
            "filename": "payload",
            "is_media": false,
            "is_torrent": true,
            "torrent_encryption_policy": "force-encryption"
        }))
        .expect("frontend enqueue payload should deserialize");

        assert_eq!(
            item.into_task().payload.torrent_encryption_policy.as_deref(),
            Some("force-encryption")
        );
    }

    #[test]
    fn enqueue_item_preserves_torrent_tracker_timing() {
        let item: EnqueueItem = serde_json::from_value(serde_json::json!({
            "id": "torrent-tracker-timing",
            "queue_id": "main",
            "url": "magnet:?xt=urn:btih:0123456789012345678901234567890123456789",
            "destination": "/tmp/downloads",
            "filename": "payload",
            "is_media": false,
            "is_torrent": true,
            "torrent_tracker_connect_timeout": 11,
            "torrent_tracker_timeout": 22,
            "torrent_tracker_interval": 33
        }))
        .expect("frontend enqueue payload should deserialize");

        let payload = item.into_task().payload;
        assert_eq!(payload.torrent_tracker_connect_timeout, Some(11));
        assert_eq!(payload.torrent_tracker_timeout, Some(22));
        assert_eq!(payload.torrent_tracker_interval, Some(33));
    }

    #[test]
    fn torrent_network_settings_are_normalized_and_bounded() {
        assert_eq!(
            normalize_torrent_port_spec(Some(" 6881-6999, 7000 "), "TCP listen ports").unwrap(),
            Some("6881-6999,7000".to_string())
        );
        assert_eq!(
            normalize_torrent_external_ip(Some(" 2001:db8::1 ")).unwrap(),
            Some("2001:db8::1".to_string())
        );
        assert_eq!(
            normalize_torrent_dht_entry_point(Some("Bootstrap.Example:6881"), false).unwrap(),
            Some("bootstrap.example:6881".to_string())
        );
        assert_eq!(
            normalize_torrent_dht_entry_point(Some("[2001:db8::1]:6881"), true).unwrap(),
            Some("[2001:db8::1]:6881".to_string())
        );
        assert_eq!(
            normalize_torrent_dht_listen_addr6(Some("2001:db8::2")).unwrap(),
            Some("2001:db8::2".to_string())
        );
        assert_eq!(
            normalize_torrent_lpd_interface(Some("en0")).unwrap(),
            Some("en0".to_string())
        );
        assert_eq!(
            normalize_torrent_peer_id_prefix(Some("-FL-1-3-1-")).unwrap(),
            Some("-FL-1-3-1-".to_string())
        );
        assert_eq!(
            normalize_torrent_peer_agent(Some("Firelink/1.3.1")).unwrap(),
            Some("Firelink/1.3.1".to_string())
        );
        assert!(torrent_port_spec_contains("6800-6802,6881", 6801));
        assert!(!torrent_port_spec_contains("6800-6802,6881", 6803));
        assert_eq!(normalize_torrent_port_spec(Some(" "), "TCP listen ports").unwrap(), None);
        assert_eq!(
            normalize_torrent_port_spec(Some("1024"), "TCP listen ports").unwrap(),
            Some("1024".to_string())
        );
    }

    #[test]
    fn torrent_network_settings_reject_unsafe_or_malformed_values() {
        for value in ["0", "1023", "65536", "7000-6999", "6881,", "6881-"] {
            assert!(
                normalize_torrent_port_spec(Some(value), "TCP listen ports").is_err(),
                "{value}"
            );
        }
        assert!(normalize_torrent_external_ip(Some("example.com")).is_err());
        assert!(normalize_torrent_dht_entry_point(Some("example.com"), false).is_err());
        assert!(normalize_torrent_dht_entry_point(Some("[2001:db8::1]:6881"), false).is_err());
        assert!(normalize_torrent_dht_entry_point(Some("2001:db8::1:6881"), true).is_err());
        assert!(normalize_torrent_dht_listen_addr6(Some("127.0.0.1")).is_err());
        assert!(normalize_torrent_lpd_interface(Some("en0\n--bad")).is_err());
        assert!(normalize_torrent_peer_id_prefix(Some("é")).is_err());
        assert!(normalize_torrent_peer_id_prefix(Some("123456789012345678901")).is_err());
        assert!(normalize_torrent_peer_agent(Some("agent\nname")).is_err());
        assert!(normalize_torrent_peer_agent(Some(&"a".repeat(MAX_TORRENT_PEER_AGENT_LENGTH + 1))).is_err());
        assert!(
            normalize_torrent_port_spec(
                Some(&"1".repeat(MAX_TORRENT_NETWORK_VALUE_LENGTH + 1)),
                "TCP listen ports"
            )
            .is_err()
        );
    }

    #[test]
    fn torrent_trackers_are_normalized_and_deduplicated() {
        assert_eq!(
            normalize_torrent_trackers(Some(
                " https://tracker.example/announce\nudp://tracker.example:6969/announce\nhttps://tracker.example/announce "
            ))
            .unwrap(),
            Some("https://tracker.example/announce,udp://tracker.example:6969/announce".to_string())
        );
        assert_eq!(normalize_torrent_trackers(Some("  \n\n  ")).unwrap(), None);
    }

    #[test]
    fn torrent_trackers_reject_unsafe_or_unbounded_values() {
        for value in [
            "ftp://tracker.example/announce",
            "https://user:pass@tracker.example/announce",
            "https://tracker.example/announce#fragment",
            "https://127.0.0.1/announce",
            "https://localhost/announce",
            "https://tracker.example/announce,",
            "https://",
        ] {
            assert!(normalize_torrent_trackers(Some(value)).is_err(), "{value}");
        }
        assert_eq!(
            normalize_torrent_trackers(Some(
                "https://this-tracker-does-not-resolve.invalid/announce"
            ))
            .unwrap(),
            Some("https://this-tracker-does-not-resolve.invalid/announce".to_string())
        );
        let too_many = (0..=MAX_TORRENT_TRACKERS)
            .map(|index| format!("https://tracker{index}.example/announce"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(normalize_torrent_trackers(Some(&too_many)).is_err());
    }

    #[test]
    fn torrent_fallback_mirrors_use_the_dedicated_http_policy() {
        assert_eq!(
            normalize_torrent_mirror_uris(Some(
                " https://mirror.example/one\nhttps://mirror.example/one\nhttps://mirror.example/two "
            ))
            .unwrap(),
            vec![
                "https://mirror.example/one".to_string(),
                "https://mirror.example/two".to_string()
            ]
        );
        for value in [
            "ftp://mirror.example/file",
            "sftp://mirror.example/file",
            "https://user:pass@mirror.example/file",
            "https://mirror.example/file#fragment",
            "https://127.0.0.1/file",
            "https://mirror.localhost/file",
        ] {
            assert!(
                normalize_torrent_mirror_uris(Some(value)).is_err(),
                "{value}"
            );
        }
    }

    #[test]
    fn initial_torrent_web_seed_readback_keeps_existing_and_explicit_uris() {
        let current = HashMap::from([
            (
                1,
                HashSet::from(["https://embedded.example/file".to_string()]),
            ),
            (
                2,
                HashSet::from(["https://legacy.example/file".to_string()]),
            ),
        ]);
        let explicit = vec![(1, "https://explicit.example/file".to_string())];
        let mut expected = current.clone();
        expected
            .get_mut(&1)
            .expect("file 1 should be present")
            .insert("https://explicit.example/file".to_string());

        assert_eq!(
            expected_initial_torrent_web_seed_state(&current, &explicit),
            expected
        );
    }

    #[test]
    fn torrent_tracker_destination_validation_keeps_dns_route_owned() {
        assert!(validate_torrent_tracker_destinations(&[
            "https://tracker-does-not-resolve.invalid/announce".to_string(),
            "udp://tracker-does-not-resolve.invalid:6969/announce".to_string(),
        ])
        .is_ok());
        for tracker in [
            "https://127.0.0.1/announce",
            "https://[::1]/announce",
            "udp://localhost:6969/announce",
        ] {
            assert!(
                validate_torrent_tracker_destinations(&[tracker.to_string()]).is_err(),
                "{tracker}"
            );
        }
    }

    #[test]
    fn aria2_web_seed_readback_keeps_file_ownership_separate() {
        let files = vec![
            crate::ipc::TorrentFile {
                index: 1,
                path: "one.bin".to_string(),
                length: 1,
            },
            crate::ipc::TorrentFile {
                index: 2,
                path: "two.bin".to_string(),
                length: 1,
            },
        ];
        let result = serde_json::json!([
            {
                "index": "1",
                "uris": [{"uri": "https://mirror.example/bundle/one.bin"}]
            },
            {
                "index": "2",
                "uris": [{"uri": "https://mirror.example/bundle/two.bin"}]
            }
        ]);
        let state = normalize_aria2_torrent_file_uris(
            parse_aria2_torrent_file_uris(&result).unwrap(),
            &files,
        )
        .unwrap();

        assert!(state[&1].contains("https://mirror.example/bundle/one.bin"));
        assert!(!state[&1].contains("https://mirror.example/bundle/two.bin"));
        assert!(state[&2].contains("https://mirror.example/bundle/two.bin"));
        assert!(normalize_aria2_torrent_file_uris(
            parse_aria2_torrent_file_uris(&serde_json::json!([
                {"index": "0", "uris": []},
                {"index": "2", "uris": []}
            ]))
            .unwrap(),
            &files,
        )
        .is_err());
    }

    #[test]
    fn torrent_progress_hides_padding_without_reindexing_payload_files() {
        let files = [
            crate::ipc::TorrentFile { index: 1, path: "first".into(), length: 10 },
            crate::ipc::TorrentFile { index: 3, path: "last".into(), length: 20 },
        ];
        let padding = [crate::ipc::TorrentFile { index: 2, path: "padding".into(), length: 6 }];
        let status = serde_json::json!([
            {"index": "1", "length": "10", "completedLength": "10", "selected": "true"},
            {"index": "2", "length": "6", "completedLength": "6", "selected": "false"},
            {"index": "3", "length": "20", "completedLength": "8", "selected": "true"},
        ]);
        let progress = parse_torrent_file_progress(status, &files, &padding).unwrap();
        assert_eq!(
            progress.files.iter().map(|file| (file.index, file.completed_length)).collect::<Vec<_>>(),
            [(1, 10), (3, 8)]
        );
    }

    #[test]
    fn aria2_expands_unscoped_web_seed_baselines_per_torrent_file() {
        let metadata = crate::torrent::ParsedTorrent {
            name: "bundle".to_string(),
            total_bytes: 2,
            files: vec![
                crate::ipc::TorrentFile {
                    index: 1,
                    path: "folder/one.bin".to_string(),
                    length: 1,
                },
                crate::ipc::TorrentFile {
                    index: 2,
                    path: "two.bin".to_string(),
                    length: 1,
                },
            ],
            padding_files: Vec::new(),
            is_multi_file: true,
            info_hash: "0123456789abcdef0123456789abcdef01234567".to_string(),
            web_seeds: Vec::new(),
        };
        let expanded = expand_torrent_web_seed_sources(
            &["https://mirror.example/base".to_string()],
            &metadata,
        )
        .unwrap();

        assert_eq!(
            expanded,
            HashSet::from([
                (
                    1,
                    "https://mirror.example/base/bundle/folder/one.bin".to_string()
                ),
                (2, "https://mirror.example/base/bundle/two.bin".to_string()),
            ])
        );
    }

    #[test]
    fn torrent_web_seed_change_preserves_baseline_and_removes_only_explicit_pairs() {
        let current = HashMap::from([
            (
                1,
                HashSet::from([
                    "https://mirror.example/bundle/one.bin".to_string(),
                    "https://explicit.example/one.bin".to_string(),
                ]),
            ),
            (
                2,
                HashSet::from(["https://mirror.example/bundle/two.bin".to_string()]),
            ),
        ]);
        let baseline = HashSet::from([
            (1, "https://mirror.example/bundle/one.bin".to_string()),
            (2, "https://mirror.example/bundle/two.bin".to_string()),
        ]);
        let old = vec![
            (1, "https://mirror.example/bundle/one.bin".to_string()),
            (1, "https://explicit.example/one.bin".to_string()),
        ];
        let new = vec![(2, "https://explicit.example/two.bin".to_string())];

        let (expected, changes) =
            plan_torrent_web_seed_change(&current, &baseline, &old, &new).unwrap();
        assert_eq!(
            changes,
            vec![
                (
                    1,
                    vec!["https://explicit.example/one.bin".to_string()],
                    Vec::new(),
                ),
                (
                    2,
                    Vec::new(),
                    vec!["https://explicit.example/two.bin".to_string()],
                ),
            ]
        );
        assert_eq!(
            expected[&1],
            HashSet::from(["https://mirror.example/bundle/one.bin".to_string()])
        );
        assert_eq!(
            expected[&2],
            HashSet::from([
                "https://mirror.example/bundle/two.bin".to_string(),
                "https://explicit.example/two.bin".to_string(),
            ])
        );
    }

    #[test]
    fn torrent_web_seed_change_rejects_unknown_file_indices_without_panicking() {
        let current = HashMap::from([
            (1, HashSet::from(["https://mirror.example/one".to_string()])),
            (2, HashSet::from(["https://mirror.example/two".to_string()])),
        ]);

        let result = plan_torrent_web_seed_change(
            &current,
            &HashSet::new(),
            &[],
            &[(999, "https://explicit.example/unknown".to_string())],
        );

        assert!(result.is_err());
    }

    #[test]
    fn torrent_exclude_trackers_support_wildcard_and_normalized_uris() {
        assert_eq!(normalize_torrent_exclude_trackers(Some("*")).unwrap(), Some("*".to_string()));
        assert_eq!(
            normalize_torrent_exclude_trackers(Some(
                " https://tracker.example/announce\nudp://tracker.example:6969/announce "
            ))
            .unwrap(),
            Some("https://tracker.example/announce,udp://tracker.example:6969/announce".to_string())
        );
        assert_eq!(normalize_torrent_exclude_trackers(Some("  \n\n  ")).unwrap(), None);
    }

    #[test]
    fn torrent_exclude_trackers_reject_unsafe_or_ambiguous_values() {
        for value in [
            "ftp://tracker.example/announce",
            "https://user:pass@tracker.example/announce",
            "https://tracker.example/announce#fragment",
            "https://tracker.example/announce,*",
            "*,https://tracker.example/announce",
            "https://tracker.example/announce,",
        ] {
            assert!(normalize_torrent_exclude_trackers(Some(value)).is_err(), "{value}");
        }
    }

    #[test]
    fn torrent_tracker_timing_is_bounded_and_preserves_aria2_defaults() {
        assert_eq!(normalize_torrent_tracker_connect_timeout(None).unwrap(), None);
        assert_eq!(
            normalize_torrent_tracker_connect_timeout(Some(1)).unwrap(),
            Some(1)
        );
        assert_eq!(
            normalize_torrent_tracker_request_timeout(Some(MAX_TORRENT_TRACKER_TIMEOUT)).unwrap(),
            Some(MAX_TORRENT_TRACKER_TIMEOUT)
        );
        assert_eq!(normalize_torrent_tracker_interval(Some(0)).unwrap(), Some(0));
        assert!(normalize_torrent_tracker_connect_timeout(Some(0)).is_err());
        assert!(normalize_torrent_tracker_request_timeout(Some(0)).is_err());
        assert!(normalize_torrent_tracker_interval(Some(MAX_TORRENT_TRACKER_INTERVAL + 1)).is_err());

        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_tracker_connect_timeout: Some(11),
            torrent_tracker_timeout: Some(22),
            torrent_tracker_interval: Some(33),
            ..Default::default()
        };
        apply_aria2_torrent_options(&mut options, &payload).unwrap();
        assert_eq!(
            options.get("bt-tracker-connect-timeout"),
            Some(&serde_json::json!("11"))
        );
        assert_eq!(
            options.get("bt-tracker-timeout"),
            Some(&serde_json::json!("22"))
        );
        assert_eq!(
            options.get("bt-tracker-interval"),
            Some(&serde_json::json!("33"))
        );
    }

    #[test]
    fn torrent_tracker_timing_is_not_applied_to_non_torrent_payloads() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            torrent_tracker_connect_timeout: Some(11),
            torrent_tracker_timeout: Some(22),
            torrent_tracker_interval: Some(33),
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert!(!options.contains_key("bt-tracker-connect-timeout"));
        assert!(!options.contains_key("bt-tracker-timeout"));
        assert!(!options.contains_key("bt-tracker-interval"));
    }

    #[test]
    fn torrent_max_open_files_is_bounded() {
        assert_eq!(normalize_torrent_max_open_files(1).unwrap(), 1);
        assert_eq!(
            normalize_torrent_max_open_files(MAX_TORRENT_MAX_OPEN_FILES).unwrap(),
            MAX_TORRENT_MAX_OPEN_FILES
        );
        assert!(normalize_torrent_max_open_files(0).is_err());
        assert!(normalize_torrent_max_open_files(MAX_TORRENT_MAX_OPEN_FILES + 1).is_err());
    }

    #[test]
    fn torrent_trackers_are_emitted_as_the_aria2_tracker_option() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_trackers: Some("https://tracker.example/announce".to_string()),
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert_eq!(
            options.get("bt-tracker"),
            Some(&serde_json::json!("https://tracker.example/announce"))
        );
    }

    #[test]
    fn torrent_exclude_trackers_are_emitted_as_the_aria2_option() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_exclude_trackers: Some("*".to_string()),
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert_eq!(
            options.get("bt-exclude-tracker"),
            Some(&serde_json::json!("*"))
        );
    }

    #[test]
    fn torrent_stop_timeout_is_normalized_and_emitted() {
        assert_eq!(normalize_torrent_stop_timeout(None).unwrap(), None);
        assert_eq!(normalize_torrent_stop_timeout(Some(0)).unwrap(), Some(0));
        assert_eq!(
            normalize_torrent_stop_timeout(Some(MAX_TORRENT_STOP_TIMEOUT)).unwrap(),
            Some(MAX_TORRENT_STOP_TIMEOUT)
        );
        assert!(normalize_torrent_stop_timeout(Some(MAX_TORRENT_STOP_TIMEOUT + 1)).is_err());

        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_stop_timeout: Some(300),
            ..Default::default()
        };
        apply_aria2_torrent_options(&mut options, &payload).unwrap();
        assert_eq!(
            options.get("bt-stop-timeout"),
            Some(&serde_json::json!("300"))
        );

        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_stop_timeout: Some(0),
            ..Default::default()
        };
        apply_aria2_torrent_options(&mut options, &payload).unwrap();
        assert_eq!(
            options.get("bt-stop-timeout"),
            Some(&serde_json::json!("0"))
        );
    }

    #[test]
    fn torrent_stop_timeout_is_not_applied_to_non_torrent_payloads() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            torrent_stop_timeout: Some(300),
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert!(!options.contains_key("bt-stop-timeout"));
    }

    #[test]
    fn torrent_piece_priority_is_normalized_and_bounded() {
        assert_eq!(
            normalize_torrent_prioritize_piece(Some(" tail = 64k, HEAD ")).unwrap(),
            Some("head,tail=64K".to_string())
        );
        assert_eq!(
            normalize_torrent_prioritize_piece(Some("head=1m,tail=1024M")).unwrap(),
            Some("head=1M,tail=1024M".to_string())
        );
        assert_eq!(normalize_torrent_prioritize_piece(Some(" ")).unwrap(), None);

        for value in [
            "head,head",
            "tail,tail",
            "middle",
            "head=0K",
            "tail=1G",
            "head=1🙂",
            "head=1K,",
        ] {
            assert!(
                normalize_torrent_prioritize_piece(Some(value)).is_err(),
                "{value}"
            );
        }
        assert!(normalize_torrent_prioritize_piece(Some("head=1025M")).is_err());
    }

    #[test]
    fn torrent_piece_priority_is_emitted_as_the_aria2_option() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_prioritize_piece: Some("tail=2m,head".to_string()),
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert_eq!(
            options.get("bt-prioritize-piece"),
            Some(&serde_json::json!("head,tail=2M"))
        );
    }

    #[test]
    fn torrent_piece_priority_is_not_applied_to_non_torrent_payloads() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            torrent_prioritize_piece: Some("head".to_string()),
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert!(!options.contains_key("bt-prioritize-piece"));
    }

    #[test]
    fn torrent_unselected_file_removal_requires_a_non_empty_file_selection() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_remove_unselected_file: true,
            torrent_file_indices: Some(vec![]),
            ..Default::default()
        };

        let error = apply_aria2_torrent_options(&mut options, &payload).unwrap_err();
        assert!(error.contains("file selection"));
        assert!(!options.contains_key("bt-remove-unselected-file"));
    }

    #[test]
    fn torrent_unselected_file_removal_is_emitted_only_for_selected_torrent_files() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_remove_unselected_file: true,
            torrent_file_indices: Some(vec![1]),
            ..Default::default()
        };

        apply_aria2_torrent_options(&mut options, &payload).unwrap();

        assert_eq!(
            options.get("bt-remove-unselected-file"),
            Some(&serde_json::json!("true"))
        );
    }

    #[test]
    fn torrent_unselected_file_removal_is_not_applied_without_torrent_selection() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_remove_unselected_file: true,
            ..Default::default()
        };

        let error = apply_aria2_torrent_options(&mut options, &payload).unwrap_err();
        assert!(error.contains("subset"));
    }

    #[test]
    fn torrent_peer_diagnostics_are_bounded_and_omit_identity_and_bitfields() {
        let mut result = vec![serde_json::json!({
            "peerId": "secret-peer-id",
            "ip": "192.0.2.10",
            "port": "6881",
            "bitfield": "ffffffff",
            "downloadSpeed": "10602",
            "uploadSpeed": "6890",
            "seeder": "true",
            "amChoking": "false",
            "peerChoking": "true"
        })];
        result.extend((1..MAX_TORRENT_PEER_DIAGNOSTICS + 2).map(|index| {
            serde_json::json!({
                "peerId": format!("peer-{index}"),
                "ip": format!("192.0.2.{index}"),
                "downloadSpeed": index.to_string(),
                "uploadSpeed": 0,
                "seeder": index == MAX_TORRENT_PEER_DIAGNOSTICS + 1,
                "amChoking": false,
                "peerChoking": false
            })
        }));

        let diagnostics = parse_torrent_peer_diagnostics(serde_json::Value::Array(result)).unwrap();
        assert_eq!(diagnostics.listed_peers, (MAX_TORRENT_PEER_DIAGNOSTICS + 2) as u32);
        assert_eq!(diagnostics.listed_seeders, 2);
        assert_eq!(diagnostics.peers.len(), MAX_TORRENT_PEER_DIAGNOSTICS);
        assert!(diagnostics.truncated);
        assert_eq!(diagnostics.peers[0].ip.as_deref(), Some("192.0.2.10"));
        assert_eq!(diagnostics.peers[0].port, Some(6881));
        let serialized = serde_json::to_string(&diagnostics).unwrap();
        assert!(serialized.contains("192.0.2."));
        assert!(!serialized.contains("\"port\":null"));
        assert!(!serialized.contains("peerId"));
        assert!(!serialized.contains("secret-peer-id"));
        assert!(!serialized.contains("bitfield"));
    }

    #[test]
    fn torrent_peer_diagnostics_reject_non_array_results() {
        let error = parse_torrent_peer_diagnostics(serde_json::json!({"peers": []})).unwrap_err();
        assert!(error.contains("non-array"));
    }

    #[test]
    fn torrent_peer_diagnostics_reject_malformed_peer_entries() {
        let error = parse_torrent_peer_diagnostics(serde_json::json!([{
            "seeder": true
        }, "not-a-peer"]))
        .unwrap_err();
        assert!(error.contains("malformed"));
    }

    fn test_torrent_progress_metadata() -> Vec<crate::ipc::TorrentFile> {
        vec![
            crate::ipc::TorrentFile {
                index: 1,
                path: "folder/one.bin".to_string(),
                length: 12,
            },
            crate::ipc::TorrentFile {
                index: 2,
                path: "folder/two.bin".to_string(),
                length: 7,
            },
        ]
    }

    #[test]
    fn torrent_file_progress_uses_validated_metadata_and_discards_daemon_paths() {
        let result = serde_json::json!([
            {
                "index": "2",
                "path": "/private/secret/two.bin",
                "uris": [{"uri": "https://secret.example/file"}],
                "length": "7",
                "completedLength": "3",
                "selected": "false"
            },
            {
                "index": "1",
                "path": "/private/secret/one.bin",
                "length": "12",
                "completedLength": "12",
                "selected": "true"
            }
        ]);

        let snapshot = parse_torrent_file_progress(result, &test_torrent_progress_metadata(), &[]).unwrap();
        assert_eq!(snapshot.files[0].relative_path, "folder/one.bin");
        assert_eq!(snapshot.files[0].completed_length, 12);
        assert!(snapshot.files[0].selected);
        assert_eq!(snapshot.files[1].relative_path, "folder/two.bin");
        assert_eq!(snapshot.files[1].completed_length, 3);
        assert!(!snapshot.files[1].selected);
        let serialized = serde_json::to_string(&snapshot).unwrap();
        assert!(!serialized.contains("/private/secret"));
        assert!(!serialized.contains("secret.example"));
    }

    #[test]
    fn torrent_file_progress_rejects_malformed_and_inconsistent_rows() {
        let metadata = test_torrent_progress_metadata();
        let cases = [
            (
                serde_json::json!([{
                    "index": "1",
                    "length": "not-a-number",
                    "completedLength": "0",
                    "selected": "true"
                }, {
                    "index": "2",
                    "length": "7",
                    "completedLength": "0",
                    "selected": "true"
                }]),
                "invalid file length",
            ),
            (
                serde_json::json!([{
                    "index": "1",
                    "length": "12",
                    "completedLength": "13",
                    "selected": "true"
                }, {
                    "index": "2",
                    "length": "7",
                    "completedLength": "0",
                    "selected": "true"
                }]),
                "over-complete",
            ),
            (
                serde_json::json!([{
                    "index": "1",
                    "length": "12",
                    "completedLength": "0",
                    "selected": "true"
                }, {
                    "index": "1",
                    "length": "12",
                    "completedLength": "0",
                    "selected": "true"
                }]),
                "duplicate",
            ),
            (
                serde_json::json!([{
                    "index": "3",
                    "length": "12",
                    "completedLength": "0",
                    "selected": "true"
                }, {
                    "index": "2",
                    "length": "7",
                    "completedLength": "0",
                    "selected": "true"
                }]),
                "unknown",
            ),
        ];

        for (result, expected) in cases {
            let error = parse_torrent_file_progress(result, &metadata, &[]).unwrap_err();
            assert!(error.contains(expected), "{error}");
        }
        let error = parse_torrent_file_progress(serde_json::json!([]), &metadata, &[]).unwrap_err();
        assert!(error.contains("file count"));
    }

    #[test]
    fn torrent_piece_progress_decodes_high_bit_first_and_buckets_small_torrents() {
        let snapshot = parse_torrent_piece_progress(serde_json::json!({
            "pieceLength": "16384",
            "numPieces": "10",
            "bitfield": "9040"
        }))
        .unwrap();

        assert_eq!(snapshot.piece_length, 16_384);
        assert_eq!(snapshot.num_pieces, 10);
        assert_eq!(snapshot.completed_pieces, 3);
        assert_eq!(snapshot.buckets, vec![100, 0, 0, 100, 0, 0, 0, 0, 0, 100]);
    }

    #[test]
    fn torrent_piece_progress_aggregates_to_at_most_256_balanced_buckets() {
        let bitfield = "ff".repeat(64);
        let snapshot = parse_torrent_piece_progress(serde_json::json!({
            "pieceLength": "1",
            "numPieces": "512",
            "bitfield": bitfield
        }))
        .unwrap();

        assert_eq!(snapshot.completed_pieces, 512);
        assert_eq!(snapshot.buckets.len(), 256);
        assert!(snapshot.buckets.iter().all(|value| *value == 100));
    }

    #[test]
    fn torrent_piece_progress_rejects_missing_fields_malformed_hex_and_overflow_bits() {
        let cases = [
            (serde_json::json!({}), "invalid pieceLength"),
            (
                serde_json::json!({
                    "pieceLength": "16384",
                    "numPieces": "0",
                    "bitfield": ""
                }),
                "non-positive",
            ),
            (
                serde_json::json!({
                    "pieceLength": "16384",
                    "numPieces": "8",
                    "bitfield": "xz"
                }),
                "invalid piece bitfield",
            ),
            (
                serde_json::json!({
                    "pieceLength": "16384",
                    "numPieces": "10",
                    "bitfield": "904f"
                }),
                "overflow",
            ),
        ];

        for (result, expected) in cases {
            let error = parse_torrent_piece_progress(result).unwrap_err();
            assert!(error.contains(expected), "{error}");
        }
    }

    #[test]
    fn torrent_network_limits_and_web_seed_normalization_are_bounded() {
        assert_eq!(normalize_torrent_dht_message_timeout(1).unwrap(), 1);
        assert_eq!(normalize_torrent_dht_message_timeout(60).unwrap(), 60);
        assert!(normalize_torrent_dht_message_timeout(0).is_err());
        assert!(normalize_torrent_dht_message_timeout(61).is_err());
        assert_eq!(normalize_torrent_max_concurrent_seeds(2).unwrap(), 2);
        assert!(normalize_torrent_max_concurrent_seeds(65).is_err());

        let files = vec![
            crate::ipc::TorrentFile {
                index: 1,
                path: "folder/file.bin".to_string(),
                length: 3,
            },
            crate::ipc::TorrentFile {
                index: 2,
                path: "other.txt".to_string(),
                length: 4,
            },
        ];
        let seeds = normalize_torrent_web_seeds(
            Some(&[
                crate::ipc::TorrentWebSeed {
                    file_index: 1,
                    uri: " https://mirror.example/base/ ".to_string(),
                },
                crate::ipc::TorrentWebSeed {
                    file_index: 1,
                    uri: "https://mirror.example/base/".to_string(),
                },
            ]),
            &files,
        )
        .unwrap();
        assert_eq!(seeds.len(), 1);
        assert_eq!(
            expand_torrent_web_seeds(&seeds, &files).unwrap()[0].1,
            "https://mirror.example/base/folder/file.bin"
        );
        assert!(normalize_torrent_web_seeds(
            Some(&[crate::ipc::TorrentWebSeed {
                file_index: 1,
                uri: "ftp://mirror.example/file".to_string(),
            }]),
            &files,
        )
        .is_err());
        assert!(normalize_torrent_web_seeds(
            Some(&[crate::ipc::TorrentWebSeed {
                file_index: 9,
                uri: "https://mirror.example/file".to_string(),
            }]),
            &files,
        )
        .is_err());
    }

    #[test]
    fn normal_protocol_options_use_the_protocol_specific_aria2_keys() {
        let payload = SpawnPayload {
            username: Some("alice".to_string()),
            password: Some("secret".to_string()),
            sftp_host_key_md: Some(
                "sha-1=0123456789abcdef0123456789abcdef01234567".to_string(),
            ),
            ..SpawnPayload::default()
        };
        let mut options = serde_json::Map::new();
        apply_protocol_auth_options(
            &mut options,
            &payload,
            &["ftp://example.test/file.bin".to_string()],
        );
        assert_eq!(options.get("ftp-user"), Some(&serde_json::json!("alice")));
        assert_eq!(options.get("ftp-passwd"), Some(&serde_json::json!("secret")));
        assert!(!options.contains_key("http-user"));
        assert!(!options.contains_key("ssh-host-key-md"));

        options.clear();
        apply_protocol_auth_options(
            &mut options,
            &payload,
            &["sftp://example.test/file.bin".to_string()],
        );
        assert_eq!(options.get("ftp-user"), Some(&serde_json::json!("alice")));
        assert_eq!(
            options.get("ssh-host-key-md"),
            Some(&serde_json::json!("sha-1=0123456789abcdef0123456789abcdef01234567"))
        );
        assert!(!options.contains_key("http-user"));
    }

    #[test]
    fn inline_url_credentials_are_treated_as_credential_material() {
        assert!(payload_has_credential_material(&SpawnPayload {
            url: "https://alice:secret@example.test/file".to_string(),
            ..SpawnPayload::default()
        }));
        assert!(payload_has_credential_material(&SpawnPayload {
            url: "https://example.test/file".to_string(),
            mirrors: Some("https://alice:secret@mirror.example/file".to_string()),
            ..SpawnPayload::default()
        }));
        assert!(header_name_has_credential_material("X-Request-Signature"));
        assert!(!header_name_has_credential_material("Referer"));
    }

    #[test]
    fn normal_checksum_options_enable_aria2_integrity_checks() {
        let mut options = serde_json::Map::new();
        apply_checksum_options(&mut options, Some("SHA-256=ABCDEF"));
        assert_eq!(options.get("checksum"), Some(&serde_json::json!("sha-256=ABCDEF")));
        assert_eq!(options.get("check-integrity"), Some(&serde_json::json!("true")));

        options.clear();
        apply_checksum_options(&mut options, None);
        assert!(options.is_empty());
    }

    #[test]
    fn sftp_host_key_fingerprints_are_normalized_and_bounded() {
        assert_eq!(
            normalize_sftp_host_key_md(Some(
                " SHA-1=0123456789ABCDEF0123456789ABCDEF01234567 ",
            ))
            .unwrap()
            .as_deref(),
            Some("sha-1=0123456789abcdef0123456789abcdef01234567")
        );
        assert!(normalize_sftp_host_key_md(Some("sha-256=abcd")).is_err());
        assert!(normalize_sftp_host_key_md(Some("md5=abcd")).is_err());
        assert!(normalize_sftp_host_key_md(Some("sha-1=xyzxyzxyzxyzxyzxyzxyzxyzxyzxyzxyzxyzxyzx")).is_err());
        assert_eq!(normalize_sftp_host_key_md(Some(" ")).unwrap(), None);
    }

    #[test]
    fn range_probe_does_not_forward_credentials_across_origins() {
        crate::ensure_reqwest_crypto_provider();
        let payload = SpawnPayload {
            username: Some("alice".to_string()),
            password: Some("secret".to_string()),
            cookies: Some("session=secret".to_string()),
            headers: Some("Authorization: Bearer secret\nX-Test: yes".to_string()),
            ..SpawnPayload::default()
        };
        let client = reqwest::Client::builder().build().unwrap();
        let same_origin = apply_payload_headers(
            client.get("https://example.test/file"),
            &payload,
            true,
        )
        .build()
        .unwrap();
        assert!(same_origin.headers().contains_key(reqwest::header::COOKIE));
        assert!(same_origin.headers().contains_key(reqwest::header::AUTHORIZATION));
        assert_eq!(same_origin.headers().get("x-test").unwrap(), "yes");

        let cross_origin = apply_payload_headers(
            client.get("https://cdn.example.test/file"),
            &payload,
            false,
        )
        .build()
        .unwrap();
        assert!(!cross_origin.headers().contains_key(reqwest::header::COOKIE));
        assert!(!cross_origin.headers().contains_key(reqwest::header::AUTHORIZATION));
        assert!(!cross_origin.headers().contains_key("x-test"));
    }

    #[test]
    fn range_probe_allows_http_to_https_upgrade_but_not_cross_origin_return() {
        let original = reqwest::Url::parse("http://example.test/file").unwrap();
        let upgrade = reqwest::Url::parse("https://example.test/file").unwrap();
        let unrelated = reqwest::Url::parse("https://cdn.example.test/file").unwrap();

        assert!(can_forward_payload_credentials(&original, &original));
        assert!(can_forward_payload_credentials(&original, &upgrade));
        assert!(!can_forward_payload_credentials(&original, &unrelated));
        assert!(!can_forward_payload_credentials(
            &reqwest::Url::parse("https://example.test/file").unwrap(),
            &reqwest::Url::parse("http://example.test/file").unwrap()
        ));

        let ftp_origin = reqwest::Url::parse("ftp://example.test/file").unwrap();
        assert!(can_forward_payload_credentials(
            &ftp_origin,
            &reqwest::Url::parse("ftp://example.test/other").unwrap(),
        ));
        assert!(!can_forward_payload_credentials(
            &ftp_origin,
            &reqwest::Url::parse("ftp://mirror.example.test/file").unwrap(),
        ));

        let redirected_with_credentials = reqwest::Url::parse(
            "https://alice:secret@cdn.example.test/file",
        )
        .unwrap();
        let (sanitized, credentials_allowed) = apply_redirect_credentials_policy(
            &original,
            true,
            redirected_with_credentials,
        );
        assert!(!credentials_allowed);
        assert!(sanitized.username().is_empty());
        assert!(sanitized.password().is_none());
    }

    #[tokio::test]
    async fn range_probe_fixture_follows_redirect_and_forwards_same_origin_credentials() {
        use axum::{
            http::{HeaderMap, StatusCode},
            response::{IntoResponse, Redirect},
            routing::get,
            Router,
        };

        async fn source() -> Redirect {
            Redirect::temporary("/final")
        }

        async fn final_resource(headers: HeaderMap) -> impl IntoResponse {
            let range = headers
                .get("range")
                .and_then(|value| value.to_str().ok());
            let cookie = headers
                .get("cookie")
                .and_then(|value| value.to_str().ok());
            if range == Some("bytes=0-0") && cookie == Some("session=secret") {
                (
                    StatusCode::PARTIAL_CONTENT,
                    [("content-range", "bytes 0-0/8")],
                )
                    .into_response()
            } else {
                StatusCode::UNAUTHORIZED.into_response()
            }
        }

        let app = Router::new()
            .route("/source", get(source))
            .route("/final", get(final_resource));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("fixture listener");
        let port = listener.local_addr().expect("fixture address").port();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let source_url = format!("http://127.0.0.1:{port}/source");
        let payload = SpawnPayload {
            url: source_url.clone(),
            cookies: Some("session=secret".to_string()),
            connections: Some(16),
            ..SpawnPayload::default()
        };
        let origin = reqwest::Url::parse(&source_url).expect("fixture URL");
        let probe = probe_bounded_range_support_local_test(&source_url, &payload, &origin)
            .await
            .expect("range probe");

        assert_eq!(
            probe.final_uri,
            format!("http://127.0.0.1:{port}/final")
        );
        assert_eq!(probe.range_support, BoundedRangeSupport::Supported);
        assert!(probe.credentials_allowed);
        server.abort();
    }

    #[test]
    fn public_probe_transport_failures_are_advisory_but_security_failures_are_fatal() {
        assert!(!is_fatal_range_probe_error("error sending request"));
        assert_eq!(range_probe_error_code("error sending request"), "transport");
        assert_eq!(
            range_probe_error_code("error sending request for https://example.test/file"),
            "transport"
        );
        assert!(is_fatal_range_probe_error("SSRF blocked: Private/local IP not allowed"));
        assert_eq!(
            range_probe_error_code("SSRF blocked: DNS resolution timed out"),
            "timeout"
        );
        assert_eq!(range_probe_error_code("proxy connection failed"), "proxy");
        assert_eq!(range_probe_error_code("proxy connection timed out"), "proxy");
        assert_eq!(
            range_probe_error_code("proxy connection failed: no route to host"),
            "proxy"
        );
        crate::ensure_reqwest_crypto_provider();
        let builder_error = crate::network::NetworkRoute::from_proxy(Some(
            "ftp://alice:supersecret@proxy.example:21",
        ))
        .configure_reqwest(reqwest::Client::builder())
        .unwrap()
        .build()
        .unwrap_err();
        let formatted_builder_error = crate::format_reqwest_builder_error(&builder_error);
        assert!(
            !formatted_builder_error.contains("supersecret"),
            "builder error must never leak credentials"
        );
        assert_eq!(range_probe_error_code(&formatted_builder_error), "invalid_route");
    }

    #[test]
    fn proxy_route_diagnostics_never_include_proxy_details() {
        assert_eq!(proxy_route_for_log(None), "none");
        assert_eq!(proxy_route_for_log(Some("none")), "disabled");
        assert_eq!(
            proxy_route_for_log(Some("http://user:secret@example.test:8080")),
            "configured"
        );
    }

    #[test]
    fn enqueue_item_carries_torrent_trackers_into_the_spawn_payload() {
        let item: EnqueueItem = serde_json::from_value(serde_json::json!({
            "id": "torrent-trackers",
            "queue_id": "main",
            "url": "magnet:?xt=urn:btih:0123456789012345678901234567890123456789",
            "destination": "/tmp/downloads",
            "filename": "payload",
            "is_media": false,
            "is_torrent": true,
            "torrent_trackers": "https://tracker.example/announce",
            "torrent_exclude_trackers": "*"
        }))
        .expect("frontend enqueue payload should deserialize");

        let payload = item.into_task().payload;
        assert_eq!(
            payload.torrent_trackers.as_deref(),
            Some("https://tracker.example/announce")
        );
        assert_eq!(payload.torrent_exclude_trackers.as_deref(), Some("*"));
    }

    #[test]
    fn enqueue_item_carries_normal_reliability_policy_into_the_spawn_payload() {
        let item: EnqueueItem = serde_json::from_value(serde_json::json!({
            "id": "normal-reliability",
            "queue_id": "main",
            "url": "https://example.test/file.bin",
            "destination": "/tmp/downloads",
            "filename": "file.bin",
            "minimum_normal_download_speed_kib": 64,
            "retry_not_found_errors": true,
            "adaptive_mirror_selection": false
        }))
        .expect("frontend enqueue payload should deserialize");

        let payload = item.into_task().payload;
        assert_eq!(payload.minimum_normal_download_speed_kib, 64);
        assert!(payload.retry_not_found_errors);
        assert!(!payload.adaptive_mirror_selection);
    }

    #[test]
    fn enqueue_item_carries_torrent_stop_timeout_into_the_spawn_payload() {
        let item: EnqueueItem = serde_json::from_value(serde_json::json!({
            "id": "torrent-stop-timeout",
            "queue_id": "main",
            "url": "magnet:?xt=urn:btih:0123456789012345678901234567890123456789",
            "destination": "/tmp/downloads",
            "filename": "payload",
            "is_media": false,
            "is_torrent": true,
            "torrent_stop_timeout": 300
        }))
        .expect("frontend enqueue payload should deserialize");

        assert_eq!(
            item.into_task().payload.torrent_stop_timeout,
            Some(300)
        );
    }

    #[test]
    fn enqueue_item_carries_torrent_piece_priority_into_the_spawn_payload() {
        let item: EnqueueItem = serde_json::from_value(serde_json::json!({
            "id": "torrent-piece-priority",
            "queue_id": "main",
            "url": "magnet:?xt=urn:btih:0123456789012345678901234567890123456789",
            "destination": "/tmp/downloads",
            "filename": "payload",
            "is_media": false,
            "is_torrent": true,
            "torrent_prioritize_piece": "head=2M,tail=1M"
        }))
        .expect("frontend enqueue payload should deserialize");

        assert_eq!(
            item.into_task().payload.torrent_prioritize_piece.as_deref(),
            Some("head=2M,tail=1M")
        );
    }

    #[test]
    fn enqueue_item_carries_torrent_unselected_file_removal_into_the_spawn_payload() {
        let item: EnqueueItem = serde_json::from_value(serde_json::json!({
            "id": "torrent-remove-unselected",
            "queue_id": "main",
            "url": "file:///tmp/payload.torrent",
            "destination": "/tmp/downloads",
            "filename": "payload",
            "is_media": false,
            "is_torrent": true,
            "torrent_file_indices": [1],
            "torrent_remove_unselected_file": true
        }))
        .expect("frontend enqueue payload should deserialize");

        assert!(item.into_task().payload.torrent_remove_unselected_file);
    }

    #[tokio::test]
    async fn internally_created_enqueue_advances_past_cancelled_generation() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));

        manager.cancel_enqueue_generation("torrent", 4).await;
        let generation = manager
            .next_enqueue_generation("torrent")
            .await
            .expect("a fresh generation should be available");

        assert_eq!(generation, 5);
        manager
            .reserve_enqueue_generation("torrent", generation)
            .await
            .expect("the fresh generation should not be rejected as stale");
        assert_eq!(manager.registered_lifecycle_generation("torrent").await, Some(5));
    }

    #[test]
    fn torrent_options_reject_invalid_seed_values() {
        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_seed_time: Some(f64::NAN),
            ..Default::default()
        };

        let error = apply_aria2_torrent_options(&mut options, &payload).unwrap_err();
        assert!(error.contains("seed time"));
    }

    #[test]
    fn torrent_options_reject_invalid_peer_values() {
        assert!(normalize_torrent_max_peers(Some(-1)).is_err());

        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_max_peers: Some(MAX_TORRENT_MAX_PEERS + 1),
            ..Default::default()
        };
        let error = apply_aria2_torrent_options(&mut options, &payload).unwrap_err();
        assert!(error.contains("maximum peers"));

        let mut options = serde_json::Map::new();
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_peer_speed_limit: Some("0".to_string()),
            ..Default::default()
        };
        let error = apply_aria2_torrent_options(&mut options, &payload).unwrap_err();
        assert!(error.contains("peer speed limit"));
    }

    #[tokio::test]
    async fn seeding_outcome_keeps_torrent_ownership_and_permit_live() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(
            app.handle().clone(),
            1,
            Arc::new(TestSpawner),
        );
        let payload = SpawnPayload {
            is_torrent: true,
            torrent_seed_time: Some(30.0),
            ..Default::default()
        };

        assert!(manager.ensure_aria2_permit("torrent").await);
        manager
            .aria2_payloads
            .lock()
            .await
            .insert("torrent".to_string(), payload);
        manager
            .remember_gid("torrent".to_string(), "test-gid".to_string())
            .await;
        manager
            .apply_completion("torrent", PendingOutcome::Seeding)
            .await;

        assert_eq!(manager.aria2_gid_for_download("torrent").as_deref(), Some("test-gid"));
        assert_eq!(manager.available_permits(), 0);
        assert!(manager
            .capture_seed_remaining("torrent")
            .await
            .is_some());
    }

    #[tokio::test]
    async fn pending_torrent_reconfiguration_restores_position_and_payload() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        for id in ["first", "target", "last"] {
            manager
                .push(QueuedTask {
                    id: id.to_string(),
                    queue_id: "queue".to_string(),
                    kind: TaskKind::Aria2,
                    lifecycle_generation: 0,
                    payload: SpawnPayload {
                        is_torrent: true,
                        ..Default::default()
                    },
                })
                .await
                .unwrap();
        }

        let (index, mut task) = manager
            .take_pending_task("target")
            .await
            .expect("target remains pending");
        assert_eq!(manager.pending_order(None).await, ["first", "last"]);
        task.payload.torrent_file_indices = Some(vec![2]);
        manager.restore_pending_task(index, task).await;

        assert_eq!(
            manager.pending_order(None).await,
            ["first", "target", "last"]
        );
        let (_, restored) = manager
            .take_pending_task("target")
            .await
            .expect("target was restored");
        assert_eq!(restored.payload.torrent_file_indices, Some(vec![2]));
    }

    #[tokio::test]
    async fn enabling_separate_seed_capacity_counts_existing_seeders() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(SeedSpawner));
        assert!(manager.ensure_aria2_permit("existing").await);
        manager
            .aria2_payloads
            .lock()
            .await
            .insert(
                "existing".to_string(),
                SpawnPayload {
                    is_torrent: true,
                    torrent_seed_time: Some(5.0),
                    ..Default::default()
                },
            );
        manager
            .remember_gid("existing".to_string(), "gid-existing".to_string())
            .await;
        manager
            .apply_completion("existing", PendingOutcome::Seeding)
            .await;

        assert!(!manager.is_seed_owner("existing"));
        manager.configure_seed_capacity(true, 1);
        assert!(manager.is_seed_owner("existing"));
        assert!(manager.has_active_permit("existing").await);
    }

    #[tokio::test]
    async fn system_action_safety_check_counts_separate_torrent_seed_slots() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 2, Arc::new(TestSpawner));
        manager.configure_seed_capacity(true, 1);

        assert!(manager.ensure_aria2_permit("seeder-1").await);
        assert!(matches!(
            manager.admit_seed_after_completion("seeder-1").await,
            SeedAdmissionOutcome::Seeding
        ));
        assert!(manager.is_seed_owner("seeder-1"));
        assert!(!manager.has_active_permit("seeder-1").await);

        let err = manager
            .begin_system_action(false)
            .await
            .expect_err("seeding torrent in separate slot must block non-forced system action");
        assert!(err.contains("active or queued"), "unexpected error: {err}");

        manager
            .begin_system_action(true)
            .await
            .expect("forced system action should proceed");
        manager.end_system_action();
        manager.release_seed_tracking("seeder-1");
        manager
            .begin_system_action(false)
            .await
            .expect("system action should proceed once seed slot is released");
        manager.end_system_action();
    }

    #[tokio::test]
    async fn same_epoch_gid_replacement_advances_owner_revision_only() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        let id = "same-epoch-owner-replacement";
        let epoch = manager.next_aria2_control_epoch(id).await;
        manager
            .remember_gid(id.to_string(), "gid-old".to_string())
            .await;
        let old_mapping = manager.aria2_gid_mapping("gid-old").expect("old mapping");

        manager
            .remember_gid(id.to_string(), "gid-new".to_string())
            .await;
        let new_mapping = manager.aria2_gid_mapping("gid-new").expect("new mapping");

        assert_eq!(manager.current_aria2_control_epoch(id).await, epoch);
        assert_eq!(new_mapping.epoch, old_mapping.epoch);
        assert!(new_mapping.owner_revision > old_mapping.owner_revision);
        assert!(!manager.is_current_aria2_gid_mapping("gid-old", &old_mapping));
        assert!(manager.is_current_aria2_gid_mapping("gid-new", &new_mapping));
    }

    #[tokio::test]
    async fn a_polled_terminal_event_cannot_cross_gid_ownership() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        let id = "same-gid-new-epoch";
        let gid = "0123456789abcdef";
        manager.next_aria2_control_epoch(id).await;
        manager.remember_gid(id.to_string(), gid.to_string()).await;
        let observed = manager.aria2_gid_mapping(gid).unwrap();

        let epoch = manager.next_aria2_control_epoch(id).await;
        let revision = manager.current_aria2_owner_revision(id).await;
        assert!(manager.rebind_aria2_gid_epoch(id, gid, epoch, revision).await);
        assert!(manager.map_or_buffer_aria2_event(
            gid,
            PendingAria2Outcome::new(PendingOutcome::Complete),
            Some(&observed),
        ).await.is_none());

        assert!(manager.map_or_buffer_aria2_event(
            "missing-gid",
            PendingAria2Outcome::new(PendingOutcome::Complete),
            Some(&observed),
        ).await.is_none());
        assert!(!manager.pending_completion.lock().await.contains_key("missing-gid"));
    }

    #[tokio::test]
    async fn separate_seed_capacity_pauses_fairly_and_rebinds_before_resume() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            Arc::new(SeedSpawner),
        ));
        manager.configure_seed_capacity(true, 1);
        for id in ["first", "second"] {
            manager.reserve_enqueue_generation(id, 0).await.unwrap();
            assert!(manager.ensure_aria2_permit(id).await);
            manager
                .aria2_payloads
                .lock()
                .await
                .insert(
                    id.to_string(),
                    SpawnPayload {
                        is_torrent: true,
                        torrent_seed_time: Some(5.0),
                        ..Default::default()
                    },
                );
            manager
                .remember_gid(id.to_string(), format!("gid-{id}"))
                .await;
            if id == "first" {
                manager
                    .apply_completion(id, PendingOutcome::Seeding)
                    .await;
                assert!(manager.is_seed_owner(id));
                assert!(!manager.has_active_permit(id).await);
            } else {
                manager
                    .apply_completion(id, PendingOutcome::Seeding)
                    .await;
                assert!(manager.is_waiting_to_seed(id));
                assert!(!manager.has_active_permit(id).await);
            }
        }

        manager.release_registered_id("first").await;
        assert!(manager.try_start_waiting_seed().await);
        let result = tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if manager.is_seed_owner("second") && !manager.is_waiting_to_seed("second") {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(result.is_ok(), "waiting seed did not resume after capacity was released");
        assert!(!manager.has_active_permit("second").await);
        assert_eq!(manager.current_aria2_control_epoch("second").await, 1);
    }

    #[tokio::test]
    async fn ambiguous_seed_resume_retries_without_stranding_the_seed_permit() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let spawner = Arc::new(AmbiguousResumeSeedSpawner {
            resume_calls: Arc::new(AtomicUsize::new(0)),
        });
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            spawner.clone(),
        ));
        manager.configure_seed_capacity(true, 1);
        for id in ["first", "second"] {
            manager.reserve_enqueue_generation(id, 0).await.unwrap();
            assert!(manager.ensure_aria2_permit(id).await);
            manager
                .aria2_payloads
                .lock()
                .await
                .insert(
                    id.to_string(),
                    SpawnPayload {
                        is_torrent: true,
                        torrent_seed_time: Some(5.0),
                        ..Default::default()
                    },
                );
            manager
                .remember_gid(id.to_string(), format!("gid-{id}"))
                .await;
            manager
                .apply_completion(id, PendingOutcome::Seeding)
                .await;
        }

        assert!(manager.is_waiting_to_seed("second"));
        manager.release_registered_id("first").await;
        assert!(manager.try_start_waiting_seed().await);

        let first_attempt = tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if spawner.resume_calls.load(Ordering::SeqCst) >= 1
                    && !manager.has_active_permit("second").await
                    && manager.is_waiting_to_seed("second")
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(first_attempt.is_ok(), "ambiguous seed resume was not retained safely");

        manager.wake_seed_waiters();
        let recovered = tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if spawner.resume_calls.load(Ordering::SeqCst) >= 2
                    && manager.is_seed_owner("second")
                    && !manager.is_waiting_to_seed("second")
                    && !manager.has_active_permit("second").await
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(
            recovered.is_ok(),
            "ambiguous seed resume did not reconcile after the daemon became reachable"
        );
        assert_eq!(manager.current_aria2_control_epoch("second").await, 1);
    }

    #[tokio::test]
    async fn unexpected_seeding_outcome_without_policy_is_reconciled_as_complete() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(
            app.handle().clone(),
            1,
            Arc::new(TestSpawner),
        );

        assert!(manager.ensure_aria2_permit("torrent").await);
        manager
            .aria2_payloads
            .lock()
            .await
            .insert(
                "torrent".to_string(),
                SpawnPayload {
                    is_torrent: true,
                    ..Default::default()
                },
            );
        manager
            .apply_completion("torrent", PendingOutcome::Seeding)
            .await;

        assert_eq!(manager.aria2_gid_for_download("torrent"), None);
        assert_eq!(manager.available_permits(), 1);
    }

    #[test]
    fn aria2_connection_options_never_emit_zero_connections() {
        let mut options = serde_json::Map::new();

        apply_aria2_connection_options(&mut options, 0);

        assert_eq!(options.get("split"), Some(&serde_json::json!("1")));
        assert_eq!(
            options.get("max-connection-per-server"),
            Some(&serde_json::json!("1"))
        );
    }

    #[test]
    fn aria2_recovery_rebuilds_when_force_pause_races_with_removal() {
        assert!(aria2_recovery_should_rebuild_after_pause_error("removed"));
        assert!(!aria2_recovery_should_rebuild_after_pause_error("paused"));
        assert!(!aria2_recovery_should_rebuild_after_pause_error("active"));
    }

    #[test]
    fn aria2_connection_options_clamp_untrusted_connection_counts() {
        let mut options = serde_json::Map::new();

        apply_aria2_connection_options(&mut options, i32::MAX);

        assert_eq!(options.get("split"), Some(&serde_json::json!("16")));
        assert_eq!(
            options.get("max-connection-per-server"),
            Some(&serde_json::json!("16"))
        );
    }

    #[tokio::test]
    async fn stale_aria2_connection_options_cannot_overwrite_a_newer_epoch() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let manager = QueueManager::test_new(app.handle().clone(), 1, Arc::new(TestSpawner));
        let first_epoch = manager.next_aria2_control_epoch("download").await;

        manager
            .set_aria2_connection_options("download", first_epoch, 1)
            .await;
        assert_eq!(
            manager
                .aria2_effective_connections("download", first_epoch)
                .await,
            Some(1)
        );

        let second_epoch = manager.next_aria2_control_epoch("download").await;
        assert_eq!(
            manager
                .aria2_effective_connections("download", second_epoch)
                .await,
            None
        );
        manager
            .set_aria2_connection_options("download", second_epoch, 4)
            .await;
        manager
            .set_aria2_connection_options("download", first_epoch, 1)
            .await;
        assert_eq!(
            manager
                .aria2_effective_connections("download", second_epoch)
                .await,
            Some(4)
        );
    }

    #[test]
    fn aria2_add_uri_uses_the_prepared_attempt_uris() {
        let prepared = vec!["https://cdn.example.test/signed-attempt".to_string()];
        let source = "https://downloads.example.test/stable-source";
        let params = aria2_add_uri_params(prepared.clone(), serde_json::Map::new());

        assert_eq!(params[0], serde_json::json!(prepared));
        assert_ne!(params[0], serde_json::json!([source]));
    }

    #[test]
    fn bounded_range_probe_accepts_exact_requested_byte() {
        assert_eq!(
            classify_bounded_range_response(
                reqwest::StatusCode::PARTIAL_CONTENT,
                parse_content_range("bytes 0-0/383882118"),
            ),
            BoundedRangeSupport::Supported
        );
    }

    #[test]
    fn bounded_range_probe_accepts_case_insensitive_content_range_unit() {
        assert_eq!(
            classify_bounded_range_response(
                reqwest::StatusCode::PARTIAL_CONTENT,
                parse_content_range("Bytes 0-0/383882118"),
            ),
            BoundedRangeSupport::Supported
        );
    }

    #[test]
    fn aria2_proxy_value_rejects_socks_proxies() {
        assert_eq!(aria2_all_proxy_value("none").unwrap().as_deref(), Some(""));
        assert_eq!(
            aria2_all_proxy_value("http://127.0.0.1:8080")
                .unwrap()
                .as_deref(),
            Some("http://127.0.0.1:8080")
        );
        assert!(aria2_all_proxy_value("socks5://127.0.0.1:1080")
            .unwrap_err()
            .contains("does not support the configured SOCKS proxy"));
    }

    #[test]
    fn bounded_range_probe_treats_expanded_response_as_unknown() {
        assert_eq!(
            classify_bounded_range_response(
                reqwest::StatusCode::PARTIAL_CONTENT,
                parse_content_range("bytes 0-383882117/383882118"),
            ),
            BoundedRangeSupport::Unknown
        );
    }

    #[test]
    fn bounded_range_probe_classifies_ignored_range_request_as_unsupported() {
        assert_eq!(
            classify_bounded_range_response(reqwest::StatusCode::OK, None),
            BoundedRangeSupport::Unsupported
        );
    }

    #[test]
    fn content_range_rejects_impossible_lengths() {
        assert_eq!(parse_content_range("bytes 0-0/0"), None);
        assert_eq!(parse_content_range("bytes 1-0/1024"), None);
        assert_eq!(parse_content_range("bytes 0-0/*"), Some((0, 0, None)));
        assert_eq!(
            parse_content_range("bytes 0-0/1024"),
            Some((0, 0, Some(1024)))
        );
    }

    #[test]
    fn bounded_range_probe_classifies_explicit_range_rejection() {
        assert_eq!(
            classify_bounded_range_response(reqwest::StatusCode::RANGE_NOT_SATISFIABLE, None),
            BoundedRangeSupport::Unsupported
        );
    }

    #[test]
    fn aria2_piece_options_preserve_a_legacy_checkpoint_layout() {
        let mut header = [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 16, 0, 0];
        let mut options = serde_json::Map::new();
        apply_aria2_piece_options(
            &mut options,
            true,
            normal_aria2_checkpoint_piece_length(&header),
            Some(5 * 1024 * 1024 * 1024),
        );
        assert_eq!(options["piece-length"], "1048576");
        assert_eq!(options["min-split-size"], "64K");
        assert!(!options.contains_key("allow-piece-length-change"));

        header[5] = 1;
        assert_eq!(normal_aria2_checkpoint_piece_length(&header), None);
        apply_aria2_piece_options(&mut options, true, None, None);
        assert_eq!(options["piece-length"], "128K");
        assert_eq!(options["min-split-size"], "64K");

        // Fresh transfers adapt piece-length to expected file size while
        // keeping min-split-size at 64K to avoid tail connection drop-off.
        apply_aria2_piece_options(&mut options, true, None, Some(4 * 1024 * 1024));
        assert_eq!(options["piece-length"], "64K");
        assert_eq!(options["min-split-size"], "64K");

        apply_aria2_piece_options(&mut options, true, None, Some(8 * 1024 * 1024 * 1024));
        assert_eq!(options["piece-length"], "512K");
        assert_eq!(options["min-split-size"], "64K");
    }

    #[test]
    fn unsupported_ranges_reduce_effective_connections_to_one() {
        assert_eq!(
            effective_connections_for_range_support(16, BoundedRangeSupport::Unsupported),
            1
        );
        assert_eq!(
            effective_connections_for_range_support(16, BoundedRangeSupport::Supported),
            16
        );
        assert_eq!(
            effective_connections_for_range_support(16, BoundedRangeSupport::Unknown),
            16
        );
        assert_eq!(
            effective_connections_for_range_support(1, BoundedRangeSupport::Unsupported),
            1
        );
    }

    #[tokio::test]
    async fn prepare_normal_transfer_excludes_broken_or_mismatched_mirrors_without_killing_split() {
        use axum::{http::StatusCode, response::IntoResponse, routing::get, Router};

        async fn primary_ok() -> impl IntoResponse {
            (
                StatusCode::PARTIAL_CONTENT,
                [("content-range", "bytes 0-0/1024")],
            )
        }
        async fn mirror_ok() -> impl IntoResponse {
            (
                StatusCode::PARTIAL_CONTENT,
                [("content-range", "bytes 0-0/1024")],
            )
        }
        async fn mirror_not_found() -> impl IntoResponse {
            StatusCode::NOT_FOUND
        }
        async fn mirror_no_range() -> impl IntoResponse {
            StatusCode::RANGE_NOT_SATISFIABLE
        }
        async fn mirror_ignores_range() -> impl IntoResponse {
            vec![0u8; 1024]
        }
        async fn mirror_bad_range() -> impl IntoResponse {
            (
                StatusCode::PARTIAL_CONTENT,
                [("content-range", "bytes 1-1/1024")],
            )
        }
        async fn mirror_wrong_size() -> impl IntoResponse {
            (
                StatusCode::PARTIAL_CONTENT,
                [("content-range", "bytes 0-0/2048")],
            )
        }

        let app = Router::new()
            .route("/primary", get(primary_ok))
            .route("/mirror-ok", get(mirror_ok))
            .route("/mirror-404", get(mirror_not_found))
            .route("/mirror-416", get(mirror_no_range))
            .route("/mirror-200", get(mirror_ignores_range))
            .route("/mirror-bad-range", get(mirror_bad_range))
            .route("/mirror-size", get(mirror_wrong_size));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("fixture listener");
        let port = listener.local_addr().expect("fixture address").port();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base = format!("http://127.0.0.1:{port}");
        let payload = SpawnPayload {
            url: format!("{base}/primary"),
            mirrors: Some(format!(
                "{base}/mirror-404\n{base}/mirror-416\n{base}/mirror-200\n\
                 {base}/mirror-bad-range\n{base}/mirror-size\n{base}/mirror-ok"
            )),
            connections: Some(8),
            ..SpawnPayload::default()
        };

        let prepared = prepare_normal_transfer_with_local_override("dl-1", 1, &payload, true)
            .await
            .expect("healthy mirrors should succeed");

        assert_eq!(prepared.effective_connections, 8);
        assert_eq!(
            prepared.uris,
            vec![format!("{base}/primary"), format!("{base}/mirror-ok")]
        );

        server.abort();
    }

    #[tokio::test]
    async fn prepare_normal_transfer_clamps_to_one_when_all_uris_reject_ranges() {
        use axum::{http::StatusCode, response::IntoResponse, routing::get, Router};

        async fn no_range() -> impl IntoResponse {
            StatusCode::RANGE_NOT_SATISFIABLE
        }

        let app = Router::new()
            .route("/primary", get(no_range))
            .route("/mirror", get(no_range));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("fixture listener");
        let port = listener.local_addr().expect("fixture address").port();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base = format!("http://127.0.0.1:{port}");
        let payload = SpawnPayload {
            url: format!("{base}/primary"),
            mirrors: Some(format!("{base}/mirror")),
            connections: Some(8),
            ..SpawnPayload::default()
        };

        let prepared = prepare_normal_transfer_with_local_override("dl-2", 1, &payload, true)
            .await
            .expect("416 fallback should still prepare transfer");

        assert_eq!(prepared.effective_connections, 1);
        assert_eq!(
            prepared.uris,
            vec![format!("{base}/primary"), format!("{base}/mirror")]
        );

        server.abort();
    }

    #[tokio::test]
    async fn prepare_normal_transfer_excludes_broken_primary_when_healthy_mirror_exists() {
        use axum::{http::StatusCode, response::IntoResponse, routing::get, Router};

        async fn primary_not_found() -> impl IntoResponse {
            (
                StatusCode::NOT_FOUND,
                [("content-range", "bytes */0")],
            )
        }
        async fn mirror_ok() -> impl IntoResponse {
            (
                StatusCode::PARTIAL_CONTENT,
                [("content-range", "bytes 0-0/1024")],
            )
        }

        let app = Router::new()
            .route("/primary-404", get(primary_not_found))
            .route("/mirror-ok", get(mirror_ok));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("fixture listener");
        let port = listener.local_addr().expect("fixture address").port();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base = format!("http://127.0.0.1:{port}");
        let payload = SpawnPayload {
            url: format!("{base}/primary-404"),
            mirrors: Some(format!("{base}/mirror-ok")),
            connections: Some(8),
            ..SpawnPayload::default()
        };

        let prepared = prepare_normal_transfer_with_local_override("dl-3", 1, &payload, true)
            .await
            .expect("healthy mirror should rescue broken primary");

        assert_eq!(prepared.effective_connections, 8);
        assert_eq!(prepared.uris, vec![format!("{base}/mirror-ok")]);

        server.abort();
    }

    #[test]
    fn aria2_range_code_is_retryable_without_global_no_uri_retry() {
        assert!(is_retryable_aria2_error(
            "aria2 error code 8: No URI available."
        ));
        assert!(!is_retryable_aria2_error("No URI available."));
    }

    #[test]
    fn aria2_stall_timeout_outcome_is_not_automatically_retried() {
        assert!(!is_retryable_aria2_error("aria2 error code 7: unfinished download"));
    }

    #[test]
    fn optional_not_found_and_low_speed_retries_use_the_firelink_budget() {
        let not_found = "aria2 error code 3: Resource not found";
        let low_speed = "aria2 error code 5: Download speed is too slow";

        assert_eq!(
            aria2_retry_action(&SpawnPayload::default(), not_found, 0),
            Aria2RetryAction::Terminal
        );
        assert_eq!(
            aria2_retry_action(
                &SpawnPayload {
                    retry_not_found_errors: true,
                    max_tries: Some(1),
                    ..SpawnPayload::default()
                },
                not_found,
                0,
            ),
            Aria2RetryAction::OrdinaryRetry
        );
        assert_eq!(
            aria2_retry_action(
                &SpawnPayload {
                    retry_not_found_errors: true,
                    max_tries: Some(1),
                    ..SpawnPayload::default()
                },
                not_found,
                1,
            ),
            Aria2RetryAction::Terminal
        );
        assert_eq!(
            aria2_retry_action(&SpawnPayload::default(), low_speed, 0),
            Aria2RetryAction::Terminal
        );
        assert_eq!(
            aria2_retry_action(
                &SpawnPayload {
                    minimum_normal_download_speed_kib: 1,
                    max_tries: Some(1),
                    ..SpawnPayload::default()
                },
                low_speed,
                0,
            ),
            Aria2RetryAction::OrdinaryRetry
        );
        assert_eq!(
            aria2_retry_action(
                &SpawnPayload {
                    is_torrent: true,
                    minimum_normal_download_speed_kib: 1,
                    retry_not_found_errors: true,
                    max_tries: Some(1),
                    ..SpawnPayload::default()
                },
                low_speed,
                0,
            ),
            Aria2RetryAction::Terminal
        );
    }

    #[test]
    fn aria2_name_resolution_error_stays_on_bounded_retry_path() {
        let error = "aria2 error code 19: Name resolution for example.test failed: Could not contact DNS servers.";
        assert!(is_retryable_aria2_error(error));
        assert_eq!(
            aria2_retry_action(
                &SpawnPayload {
                    max_tries: Some(1),
                    ..Default::default()
                },
                error,
                0,
            ),
            Aria2RetryAction::OrdinaryRetry
        );
        assert_eq!(
            aria2_retry_action(
                &SpawnPayload {
                    max_tries: Some(0),
                    ..Default::default()
                },
                error,
                0,
            ),
            Aria2RetryAction::Terminal
        );
    }

    #[test]
    fn aria2_startup_rpc_errors_are_retryable() {
        assert!(is_aria2_rpc_unavailable(
            "error trying to connect: tcp connect error: Connection refused"
        ));
        assert!(is_aria2_rpc_unavailable(
            "aria2 did not become ready: connection refused"
        ));
        assert!(is_aria2_rpc_unavailable("aria2 daemon is not ready"));
        assert!(!is_aria2_rpc_unavailable(
            "aria2 error code 3: Resource not found"
        ));
    }

    #[test]
    fn aria2_dispatch_recovery_hold_requires_explicit_daemon_unavailability() {
        assert!(is_aria2_daemon_recovery_required(
            "aria2 daemon unavailable: startup failed"
        ));
        assert!(is_aria2_daemon_recovery_required(
            "aria2 did not become ready within 15 seconds"
        ));
        assert!(is_aria2_daemon_recovery_required(
            "aria2 daemon is not ready"
        ));
        assert!(!is_aria2_daemon_recovery_required(
            "error trying to connect: tcp connect error: Connection refused"
        ));
        assert!(!is_aria2_daemon_recovery_required(
            "aria2 RPC connection reset after a temporary network fault"
        ));
        assert!(!is_aria2_daemon_recovery_required(
            "aria2 failed to start: aria2 did not become ready: connection refused"
        ));
        assert!(!is_aria2_daemon_recovery_required(
            "aria2 failed to start: aria2 exited before startup on RPC port 6800: OSSL_PROVIDER_load 'legacy' failed."
        ));
    }

    #[test]
    fn aria2_transfer_gid_is_a_stable_16_digit_option() {
        let gid = new_aria2_transfer_gid();
        assert_eq!(gid.len(), 16);
        assert!(gid
            .chars()
            .all(|character| character.is_ascii_hexdigit() && !character.is_ascii_uppercase()));

        let mut options = serde_json::Map::new();
        apply_aria2_transfer_gid(&mut options, &gid);
        let params = aria2_add_uri_params(vec!["https://example.test/file".to_string()], options);
        assert_eq!(params[1]["gid"], serde_json::json!(gid));
    }

    #[tokio::test]
    async fn ambiguous_add_rpc_adopts_the_gid_after_a_lost_response() {
        let gid = "0123456789abcdef";
        let add_calls = Arc::new(AtomicUsize::new(0));
        let status_calls = Arc::new(AtomicUsize::new(0));
        let add_calls_for_rpc = Arc::clone(&add_calls);
        let status_calls_for_rpc = Arc::clone(&status_calls);
        let result = add_transfer_rpc_with_reconciliation(
            "aria2.addUri",
            gid,
            Instant::now() + Duration::from_secs(2),
            move || {
                let attempt = add_calls_for_rpc.fetch_add(1, Ordering::SeqCst);
                async move {
                    if attempt == 0 {
                        // Aria2 accepted the request, but the client lost the
                        // response and cannot yet query the daemon.
                        Err("error sending request: connection reset".to_string())
                    } else {
                        // The retry has the same GID, so Aria2 rejects a
                        // duplicate instead of creating a second transfer.
                        Err(format!("GID#{gid} already exists"))
                    }
                }
            },
            move || {
                let attempt = status_calls_for_rpc.fetch_add(1, Ordering::SeqCst);
                async move {
                    if attempt == 0 {
                        Err("error trying to connect: connection refused".to_string())
                    } else {
                        Ok("active".to_string())
                    }
                }
            },
        )
        .await
        .expect("the accepted GID should be adopted");

        assert_eq!(result, serde_json::json!(gid));
        assert_eq!(add_calls.load(Ordering::SeqCst), 2);
        assert_eq!(status_calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn nontransient_add_rejection_does_not_adopt_an_existing_gid() {
        let gid = "0123456789abcdef";
        let status_calls = Arc::new(AtomicUsize::new(0));
        let status_calls_for_rpc = Arc::clone(&status_calls);
        let result = add_transfer_rpc_with_reconciliation(
            "aria2.addUri",
            gid,
            Instant::now() + Duration::from_secs(2),
            || async { Err("GID#0123456789abcdef is not unique".to_string()) },
            move || {
                status_calls_for_rpc.fetch_add(1, Ordering::SeqCst);
                async { Ok("active".to_string()) }
            },
        )
        .await;

        assert!(result.is_err());
        assert_eq!(status_calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn unresolved_ambiguous_add_returns_gid_for_queue_reconciliation() {
        let gid = "fedcba9876543210";
        let add_calls = Arc::new(AtomicUsize::new(0));
        let add_calls_for_rpc = Arc::clone(&add_calls);
        let result = add_transfer_rpc_with_reconciliation(
            "aria2.addTorrent",
            gid,
            Instant::now(),
            move || {
                add_calls_for_rpc.fetch_add(1, Ordering::SeqCst);
                async { Err("request timed out".to_string()) }
            },
            || async { Err("connection reset while checking status".to_string()) },
        )
        .await
        .expect("ambiguous admission remains owned by normal queue reconciliation");

        assert_eq!(result, serde_json::json!(gid));
        assert_eq!(add_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn known_aria2_startup_failure_is_returned_without_rpc_retry() {
        assert_eq!(
            aria2_startup_failure_for_port(
                0,
                Some("aria2 exited before startup with token=secret"),
                false,
            ),
            Some(
                "aria2 daemon unavailable: aria2 exited before startup with token=[redacted]"
                    .to_string()
            )
        );
        assert_eq!(
            aria2_startup_failure_for_port(
                0,
                Some("aria2 exited before startup with token=secret"),
                true,
            ),
            Some(
                "aria2 failed to start: aria2 exited before startup with token=[redacted]"
                    .to_string()
            )
        );
        assert!(aria2_startup_failure_for_port(6800, Some("daemon unavailable"), false).is_none());
        assert!(aria2_startup_failure_for_port(6800, Some("daemon unavailable"), true).is_none());
        assert!(aria2_startup_failure_for_port(0, None, false).is_none());
        assert!(aria2_startup_failure_for_port(0, None, true).is_none());
    }

    #[test]
    fn aria2_internal_attempts_do_not_multiply_firelink_retry_budget() {
        assert_eq!(aria2_attempt_limit(Some(0), 1), 1);
        assert_eq!(aria2_attempt_limit(Some(0), 16), 1);
        assert_eq!(aria2_attempt_limit(Some(10), 1), 1);
        assert_eq!(aria2_attempt_limit(Some(3), 16), 8);
        assert_eq!(aria2_attempt_limit(Some(10), 16), 8);
    }

    #[test]
    fn aria2_fallback_classifiers_handle_exact_codes_ftp_pasv_and_multi_step_403() {
        assert!(is_aria2_not_found_error("aria2 error code 3: Resource was not found"));
        assert!(!is_aria2_not_found_error("aria2 error code 32: Checksum error"));
        assert!(!is_aria2_not_found_error("aria2 error code 31: Removed"));

        let mut flags = Aria2FallbackFlags::default();
        let mut payload = SpawnPayload {
            url: "https://example.com/file.bin".to_string(),
            connections: Some(8),
            max_tries: Some(0),
            ..Default::default()
        };
        assert_eq!(
            aria2_retry_action_with_fallbacks(&payload, "HTTP/1.1 403 Forbidden", 0, false, &mut flags),
            Aria2RetryAction::OrdinaryRetry
        );
        assert!(flags.http_403_fallback_used);
        assert!(flags.browser_ua_fallback);
        payload.connections = Some(4);
        assert_eq!(
            aria2_retry_action_with_fallbacks(&payload, "HTTP/1.1 403 Forbidden", 0, false, &mut flags),
            Aria2RetryAction::OrdinaryRetry
        );
        assert!(flags.http_403_single_conn_fallback_used);

        let mut ftp_flags = Aria2FallbackFlags::default();
        let ftp_payload = SpawnPayload {
            url: "ftp://files.example.com/archive.tar".to_string(),
            max_tries: Some(0),
            ..Default::default()
        };
        assert_eq!(
            aria2_retry_action_with_fallbacks(&ftp_payload, "aria2 error code 21: FTP command failed", 0, false, &mut ftp_flags),
            Aria2RetryAction::OrdinaryRetry
        );
        assert!(ftp_flags.ftp_pasv_fallback);

        let mut single_416_flags = Aria2FallbackFlags::default();
        let single_payload = SpawnPayload {
            url: "https://example.com/partial.bin".to_string(),
            connections: Some(1),
            max_tries: Some(0),
            ..Default::default()
        };
        assert_eq!(
            aria2_retry_action_with_fallbacks(&single_payload, "HTTP/1.1 416 Range Not Satisfiable", 0, false, &mut single_416_flags),
            Aria2RetryAction::OrdinaryRetry
        );
        assert!(single_416_flags.range_fallback_used);
    }

    #[test]
    fn omitted_retry_limit_uses_the_shared_default_but_zero_stays_explicit() {
        assert_eq!(automatic_retry_limit(None), MAX_RETRIES);
        assert_eq!(automatic_retry_limit(Some(0)), 0);
        assert_eq!(automatic_retry_limit(Some(2)), 2);
    }

    #[test]
    fn torrent_availability_aggregates_local_and_peer_copies_without_exposing_bitfields() {
        let snapshot = parse_torrent_availability(
            serde_json::json!({ "numPieces": "4", "bitfield": "f0" }),
            serde_json::json!([
                { "bitfield": "30", "ip": "192.0.2.1" }
            ]),
        )
        .expect("availability should parse");
        assert_eq!(snapshot.piece_count, 4);
        assert_eq!(snapshot.connected_peers, 1);
        assert!((snapshot.availability - 1.5).abs() < f64::EPSILON);
        assert_eq!(snapshot.buckets.len(), 4);
        assert_eq!(snapshot.buckets[0].minimum_copies, 1);
    }

    #[test]
    fn torrent_availability_rejects_malformed_and_overflow_bitfields() {
        assert!(parse_torrent_availability(
            serde_json::json!({ "numPieces": "4", "bitfield": "f1" }),
            serde_json::json!([]),
        )
        .is_err());
        let snapshot = parse_torrent_availability(
            serde_json::json!({ "numPieces": "4", "bitfield": "f0" }),
            serde_json::json!([{ "bitfield": "0" }]),
        )
        .expect("malformed peer data should be omitted");
        assert_eq!(snapshot.connected_peers, 1);
        assert_eq!(snapshot.availability, 1.0);
    }

    #[test]
    fn torrent_availability_ignores_peers_before_their_bitfield_handshake() {
        let snapshot = parse_torrent_availability(
            serde_json::json!({ "numPieces": "4", "bitfield": "f0" }),
            serde_json::json!([
                { "ip": "192.0.2.1" },
                { "bitfield": "30" }
            ]),
        )
        .expect("a peer without a handshake bitfield is not malformed");
        assert_eq!(snapshot.connected_peers, 2);
        assert!((snapshot.availability - 1.5).abs() < f64::EPSILON);
    }

    #[test]
    fn torrent_telemetry_counts_only_monotonic_upload_deltas() {
        let start = Instant::now();
        let mut state = TorrentTelemetryState::new("gid-1", 7, start);
        assert_eq!(
            state.observe("gid-1", 7, Some(100), false, start),
            TorrentTelemetrySnapshot {
                uploaded_bytes: 0,
                seeded_seconds: 0
            }
        );
        assert_eq!(
            state.observe(
                "gid-1",
                7,
                Some(180),
                false,
                start + Duration::from_secs(1)
            )
            .uploaded_bytes,
            80
        );
        // A daemon counter reset establishes a new baseline and contributes
        // no bytes from the reset itself.
        assert_eq!(
            state.observe(
                "gid-1",
                7,
                Some(12),
                false,
                start + Duration::from_secs(2)
            )
            .uploaded_bytes,
            80
        );
        assert_eq!(
            state.observe(
                "gid-1",
                7,
                Some(20),
                false,
                start + Duration::from_secs(3)
            )
            .uploaded_bytes,
            88
        );
    }

    #[test]
    fn torrent_telemetry_restarts_baseline_on_gid_or_epoch_replacement() {
        let start = Instant::now();
        let mut state = TorrentTelemetryState::new("gid-1", 1, start);
        state.observe("gid-1", 1, Some(500), false, start);
        state.observe("gid-1", 1, Some(525), false, start + Duration::from_secs(1));
        let snapshot = state.observe("gid-2", 2, Some(4), false, start + Duration::from_secs(2));
        assert_eq!(snapshot.uploaded_bytes, 25);
        assert_eq!(
            state.observe("gid-2", 2, Some(9), false, start + Duration::from_secs(3))
                .uploaded_bytes,
            30
        );
    }

    #[test]
    fn torrent_telemetry_closes_the_previous_seed_interval_on_lifecycle_replacement() {
        let start = Instant::now();
        let mut state = TorrentTelemetryState::new("gid-1", 1, start);
        state.observe("gid-1", 1, Some(0), true, start);
        let snapshot = state.observe("gid-2", 2, Some(4), false, start + Duration::from_secs(3));
        assert_eq!(snapshot.seeded_seconds, 3);
        assert_eq!(snapshot.uploaded_bytes, 0);
    }

    #[test]
    fn torrent_telemetry_counts_seed_seconds_only_for_the_previous_seed_interval() {
        let start = Instant::now();
        let mut state = TorrentTelemetryState::new("gid-1", 1, start);
        state.observe("gid-1", 1, Some(0), true, start);
        assert_eq!(
            state.observe(
                "gid-1",
                1,
                Some(10),
                true,
                start + Duration::from_secs(4)
            )
            .seeded_seconds,
            4
        );
        assert_eq!(
            state.observe(
                "gid-1",
                1,
                Some(10),
                false,
                start + Duration::from_secs(9)
            )
            .seeded_seconds,
            9
        );
    }

    #[test]
    fn torrent_telemetry_caps_long_observer_gaps() {
        let start = Instant::now();
        let mut state = TorrentTelemetryState::new("gid-1", 1, start);
        state.observe("gid-1", 1, Some(0), true, start);
        let snapshot = state.observe(
            "gid-1",
            1,
            Some(1),
            true,
            start + Duration::from_secs(MAX_TORRENT_SEED_ACCOUNTING_INTERVAL_SECS + 3600),
        );
        assert_eq!(
            snapshot.seeded_seconds,
            MAX_TORRENT_SEED_ACCOUNTING_INTERVAL_SECS
        );
    }

    #[test]
    fn aria2_torrent_payload_uses_standard_padded_base64() {
        assert_eq!(
            encode_aria2_torrent_payload(b"Firelink\0torrent"),
            "RmlyZWxpbmsAdG9ycmVudA=="
        );
    }

    #[test]
    fn aria2_http_403_detector_and_fallback_cover_http2_and_custom_ua() {
        assert!(is_aria2_http_403_error("HTTP/2 403 Forbidden"));
        assert!(is_aria2_http_403_error("HTTP 403 Forbidden"));
        let payload = SpawnPayload {
            url: "https://example.com/file.bin".to_string(),
            connections: Some(1),
            user_agent: Some("CustomAgent/1.0".to_string()),
            ..SpawnPayload::default()
        };
        let mut flags = Aria2FallbackFlags::default();
        let action = aria2_retry_action_with_fallbacks(
            &payload,
            "HTTP/2 403 Forbidden",
            0,
            false,
            &mut flags,
        );
        assert_eq!(action, Aria2RetryAction::Terminal);
        assert!(!flags.browser_ua_fallback);
        let mut payload = payload;
        payload.user_agent = None;
        payload.headers = Some("User-Agent: Firefox".into());
        payload.connections = Some(4);
        assert_eq!(aria2_retry_action_with_fallbacks(
            &payload, "HTTP 403", 0, false, &mut flags,
        ), Aria2RetryAction::OrdinaryRetry);
        assert!(flags.http_403_fallback_used);
        assert!(!flags.browser_ua_fallback);
        payload.headers = None;
        let mut flags = Aria2FallbackFlags::default();
        assert_eq!(aria2_retry_action_with_fallbacks(
            &payload, "HTTP 403", 0, false, &mut flags,
        ), Aria2RetryAction::OrdinaryRetry);
        assert!(flags.browser_ua_fallback);

        // One-shot protocol fallbacks must fire even when max_tries == Some(0).
        let zero_retry_payload = SpawnPayload {
            url: "https://example.com/file.bin".to_string(),
            connections: Some(8),
            max_tries: Some(0),
            ..SpawnPayload::default()
        };
        let mut flags = Aria2FallbackFlags::default();
        assert_eq!(
            aria2_retry_action_with_fallbacks(
                &zero_retry_payload,
                "Network is unreachable",
                0,
                false,
                &mut flags,
            ),
            Aria2RetryAction::OrdinaryRetry
        );
        assert!(flags.disable_ipv6_fallback);
        assert_eq!(
            aria2_retry_action_with_fallbacks(
                &zero_retry_payload,
                "Network is unreachable",
                1,
                false,
                &mut flags,
            ),
            Aria2RetryAction::Terminal
        );

        let mut flags = Aria2FallbackFlags::default();
        assert_eq!(
            aria2_retry_action_with_fallbacks(
                &zero_retry_payload,
                "HTTP error 416 Range Not Satisfiable",
                0,
                false,
                &mut flags,
            ),
            Aria2RetryAction::OrdinaryRetry
        );
        assert!(flags.range_fallback_used);
        assert!(!is_fatal_range_probe_error("range probe redirect limit exceeded"));
    }

    #[tokio::test]
    async fn close_aria2_handoffs_unblocks_waiting_and_rejects_late_resume_permits() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let manager = Arc::new(QueueManager::test_new(
            app.handle().clone(),
            1,
            Arc::new(TestSpawner),
        ));
        let mgr_for_loop = Arc::clone(&manager);
        let handle = tokio::spawn(async move {
            mgr_for_loop.run_dispatcher().await;
        });

        // Occupy the single global slot so the resume waiter stays parked.
        let mut blocker = QueuedTask {
            id: "blocker-close".to_string(),
            queue_id: "q-close".to_string(),
            kind: TaskKind::Aria2,
            payload: SpawnPayload::default(),
            lifecycle_generation: 0,
        };
        blocker.payload.url = "https://example.com/blocker.bin".to_string();
        manager.push(blocker).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !manager.has_active_permit("blocker-close").await {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("blocker should be admitted");

        // Seed waiter and late downloads as registered before resuming.
        for id in ["waiter-close", "late-close"] {
            let mut seeded = QueuedTask {
                id: id.to_string(),
                queue_id: "q-close".to_string(),
                kind: TaskKind::Aria2,
                payload: SpawnPayload::default(),
                lifecycle_generation: 0,
            };
            seeded.payload.url = format!("https://example.com/{id}.bin");
            manager.push(seeded).await.unwrap();
            manager.remove_from_pending(id).await;
        }

        let epoch = manager.next_aria2_control_epoch("waiter-close").await;
        let waiter_mgr = Arc::clone(&manager);
        let waiter = tokio::spawn(async move {
            waiter_mgr
                .enqueue_and_wait_for_aria2_resume_permit("waiter-close", "q-close", 0, epoch)
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while !manager
                .pending_order(Some("q-close"))
                .await
                .contains(&"waiter-close".to_string())
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("waiter should be enqueued");

        // Closing handoffs for shutdown must wake the waiter with None.
        manager.close_aria2_handoffs_for_shutdown();
        let waited = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("waiter should wake immediately on shutdown close")
            .expect("waiter task join");
        assert!(waited.is_none());

        // Late resume calls after shutdown close must immediately return None
        // and leave no dangling Aria2Resume entry in the pending queue.
        let late_epoch = manager.next_aria2_control_epoch("late-close").await;
        let late = tokio::time::timeout(
            Duration::from_secs(2),
            manager.enqueue_and_wait_for_aria2_resume_permit(
                "late-close",
                "q-close",
                0,
                late_epoch,
            ),
        )
        .await
        .expect("late resume after shutdown close must not block");
        assert!(late.is_none());
        assert!(!manager
            .pending_order(Some("q-close"))
            .await
            .contains(&"late-close".to_string()));

        manager.release_permit("blocker-close").await;
        handle.abort();
    }
}
