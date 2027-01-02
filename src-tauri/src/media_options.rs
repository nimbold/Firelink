use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use ts_rs::TS;

pub const MAX_SUBTITLE_LANGS: usize = 10;
pub const MAX_AUDIO_TRACK_SELECTIONS: usize = 8;
pub const MAX_AD_KEYWORDS: usize = 16;
pub const MAX_AD_KEYWORD_CHARS: usize = 128;
pub const MAX_DASH_PERIOD_SELECTIONS: usize = 64;
pub const MAX_CENC_KEYS: usize = 16;
pub const MAX_LIVE_RECORD_LIMIT_SECS: u64 = 24 * 60 * 60;
const MAX_RETURNED_SUBTITLE_TRACKS: usize = 64;
const PRIORITY_AUTO_SUB_LANGS: &[&str] = &[
    "en", "en-US", "en-GB", "en-orig", "zh-Hans", "zh-Hant", "zh-CN", "zh",
    "es", "fr", "de", "ja", "ko", "ru", "uk", "he", "iw", "fa", "ar", "pt",
    "pt-BR", "hi", "it", "tr", "nl", "pl",
];

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/bindings/")]
pub struct MediaSubtitleTrack {
    pub lang: String,
    pub label: String,
    pub auto_generated: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/bindings/")]
pub struct MediaAudioTrack {
    pub format_id: String,
    pub language: String,
    pub label: String,
    pub ext: String,
    #[ts(type = "number | null")]
    pub abr: Option<f64>,
    pub is_default: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub channels: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/bindings/")]
pub struct MediaStreamTrack {
    pub format_id: String,
    pub kind: String,
    pub ext: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resolution: Option<String>,
    #[ts(type = "number | null")]
    pub fps: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub vcodec: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub acodec: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub dynamic_range: Option<String>,
    #[ts(type = "number | null")]
    pub tbr_kbps: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub channels: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub protocol: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub format_note: Option<String>,
    #[ts(type = "number | null")]
    pub filesize: Option<u64>,
    #[ts(type = "number | null")]
    pub filesize_approx: Option<u64>,
    #[serde(default)]
    pub has_drm: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, Default, PartialEq, Eq, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "../../src/bindings/")]
pub enum MediaSubtitleMode {
    #[default]
    None,
    Embed,
    Sidecar,
    Only,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, Default, PartialEq, Eq, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "../../src/bindings/")]
pub enum MediaSubtitleFormat {
    #[default]
    Srt,
    Vtt,
    Original,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, Default, PartialEq, Eq, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "../../src/bindings/")]
pub enum SponsorBlockMode {
    #[default]
    Off,
    Mark,
    Remove,
}

/// Transient, in-memory decryption configuration for streams the user is
/// authorized to access with their own keys. Never persisted to SQLite and
/// never written to logs or diagnostics.
#[derive(Debug, Serialize, Deserialize, Clone, Default, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/bindings/")]
pub struct MediaDecryptionConfig {
    // CENC keys in `KEY` (16-byte HEX/Base64) or `KID:KEY` form.
    #[serde(default)]
    pub cenc_keys: Vec<String>,
    // Custom HLS AES-128 key (16-byte HEX or Base64).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub hls_key: Option<String>,
    // Optional custom HLS AES-128 IV (16-byte HEX or Base64).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub hls_iv: Option<String>,
}

impl MediaDecryptionConfig {
    pub fn is_empty(&self) -> bool {
        self.cenc_keys.is_empty() && self.hls_key.is_none()
    }
}

#[derive(Debug, Serialize, Deserialize, Clone, Default, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/bindings/")]
pub struct MediaPostProcessOptions {
    #[serde(default)]
    pub subtitle_mode: MediaSubtitleMode,
    #[serde(default)]
    pub subtitle_format: MediaSubtitleFormat,
    #[serde(default)]
    pub subtitle_langs: Vec<String>,
    #[serde(default)]
    pub include_auto_subtitles: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub audio_format_id: Option<String>,
    #[serde(default)]
    pub audio_format_ids: Vec<String>,
    #[serde(default)]
    pub embed_metadata: bool,
    #[serde(default)]
    pub embed_thumbnail: bool,
    #[serde(default)]
    pub embed_chapters: bool,
    #[serde(default)]
    pub sponsor_block: SponsorBlockMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub time_range_start: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub time_range_end: Option<String>,
    #[serde(default)]
    pub live_from_start: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub live_record_limit_secs: Option<u64>,
    #[serde(default)]
    pub wait_for_video: bool,
    #[serde(default)]
    pub hls_use_mpegts: bool,
    #[serde(default)]
    pub strict_segments: bool,
    #[serde(default)]
    pub append_url_params: bool,
    #[serde(default)]
    pub hls_split_discontinuity: bool,
    #[serde(default)]
    pub ad_keywords: Vec<String>,
    #[serde(default)]
    pub selected_dash_periods: Vec<String>,
}

impl MediaPostProcessOptions {
    pub fn is_noop(&self) -> bool {
        self.subtitle_mode == MediaSubtitleMode::None
            && self.audio_format_id.is_none()
            && self.audio_format_ids.is_empty()
            && !self.embed_metadata
            && !self.embed_thumbnail
            && !self.embed_chapters
            && self.sponsor_block == SponsorBlockMode::Off
            && self.time_range_start.is_none()
            && self.time_range_end.is_none()
            && !self.live_from_start
            && self.live_record_limit_secs.is_none()
            && !self.wait_for_video
            && !self.hls_use_mpegts
            && !self.strict_segments
            && !self.append_url_params
            && !self.hls_split_discontinuity
            && self.ad_keywords.is_empty()
            && self.selected_dash_periods.is_empty()
    }

    pub fn effective_audio_format_ids(&self) -> Vec<String> {
        let mut seen = HashSet::new();
        let mut ids = Vec::new();
        for raw in self
            .audio_format_ids
            .iter()
            .map(String::as_str)
            .chain(self.audio_format_id.as_deref())
        {
            let Some(clean) = sanitize_audio_format_id(raw) else {
                continue;
            };
            if seen.insert(clean.clone()) {
                ids.push(clean);
                if ids.len() >= MAX_AUDIO_TRACK_SELECTIONS {
                    break;
                }
            }
        }
        ids
    }
}

fn default_preferred_quality() -> String {
    "best".to_string()
}

fn default_preferred_video_container() -> String {
    "mkv".to_string()
}

fn default_preferred_audio_format() -> String {
    "m4a".to_string()
}

fn default_hls_use_mpegts_live() -> bool {
    true
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/bindings/")]
pub struct MediaDefaults {
    #[serde(default = "default_preferred_quality")]
    pub preferred_quality: String,
    #[serde(default = "default_preferred_video_container")]
    pub preferred_video_container: String,
    #[serde(default = "default_preferred_audio_format")]
    pub preferred_audio_format: String,
    #[serde(default)]
    pub subtitle_mode: MediaSubtitleMode,
    #[serde(default)]
    pub subtitle_format: MediaSubtitleFormat,
    #[serde(default)]
    pub subtitle_langs: Vec<String>,
    #[serde(default)]
    pub include_auto_subtitles: bool,
    #[serde(default)]
    pub embed_metadata: bool,
    #[serde(default)]
    pub embed_thumbnail: bool,
    #[serde(default)]
    pub embed_chapters: bool,
    #[serde(default)]
    pub sponsor_block: SponsorBlockMode,
    #[serde(default)]
    pub strict_segments: bool,
    #[serde(default = "default_hls_use_mpegts_live")]
    pub hls_use_mpegts_live: bool,
}

impl Default for MediaDefaults {
    fn default() -> Self {
        Self {
            preferred_quality: default_preferred_quality(),
            preferred_video_container: default_preferred_video_container(),
            preferred_audio_format: default_preferred_audio_format(),
            subtitle_mode: MediaSubtitleMode::None,
            subtitle_format: MediaSubtitleFormat::Srt,
            subtitle_langs: Vec::new(),
            include_auto_subtitles: false,
            embed_metadata: false,
            embed_thumbnail: false,
            embed_chapters: false,
            sponsor_block: SponsorBlockMode::Off,
            strict_segments: false,
            hls_use_mpegts_live: true,
        }
    }
}

pub fn sanitize_subtitle_lang(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 24
        || trimmed.eq_ignore_ascii_case("live_chat")
        || trimmed.eq_ignore_ascii_case("all")
        || !trimmed.as_bytes()[0].is_ascii_alphabetic()
        || !trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return None;
    }
    Some(trimmed.to_string())
}

pub fn sanitize_audio_format_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed.as_bytes()[0].is_ascii_alphanumeric()
        || !trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return None;
    }
    Some(trimmed.to_string())
}

pub fn sanitize_time_timestamp(raw: &str) -> Option<(String, u64)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 12 {
        return None;
    }
    let parts: Vec<&str> = trimmed.split(':').collect();
    if parts.len() != 2 && parts.len() != 3 {
        return None;
    }
    if parts
        .iter()
        .any(|p| p.is_empty() || p.len() > 2 || !p.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let (h, m, s) = if parts.len() == 2 {
        (
            0u64,
            parts[0].parse::<u64>().ok()?,
            parts[1].parse::<u64>().ok()?,
        )
    } else {
        (
            parts[0].parse::<u64>().ok()?,
            parts[1].parse::<u64>().ok()?,
            parts[2].parse::<u64>().ok()?,
        )
    };
    if s >= 60 || (parts.len() == 3 && m >= 60) {
        return None;
    }
    let total_secs = h.checked_mul(3600)?.checked_add(m * 60)?.checked_add(s)?;
    let formatted = if h > 0 || parts.len() == 3 {
        format!("{h:02}:{m:02}:{s:02}")
    } else {
        format!("{m:02}:{s:02}")
    };
    Some((formatted, total_secs))
}

pub fn sanitize_ad_keywords(raw: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in raw {
        let trimmed = item.trim();
        if trimmed.is_empty()
            || trimmed.chars().count() > MAX_AD_KEYWORD_CHARS
            || trimmed.chars().any(char::is_control)
        {
            continue;
        }
        let key = trimmed.to_ascii_lowercase();
        if seen.insert(key) {
            out.push(trimmed.to_string());
            if out.len() >= MAX_AD_KEYWORDS {
                break;
            }
        }
    }
    out
}

pub fn sanitize_dash_period_ids(raw: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in raw {
        let trimmed = item.trim();
        if trimmed.is_empty()
            || trimmed.len() > 64
            || !trimmed
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
            if out.len() >= MAX_DASH_PERIOD_SELECTIONS {
                break;
            }
        }
    }
    out
}

/// Normalize a 16-byte key or IV expressed in HEX (32 hex chars, optional `0x`
/// prefix) or standard/URL-safe Base64 (with optional trailing `=` padding)
/// into 32 lowercase hexadecimal characters.
pub fn normalize_16_byte_hex(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return None;
    }
    let hex_candidate = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if hex_candidate.len() == 32 && hex_candidate.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Some(hex_candidate.to_ascii_lowercase());
    }
    // Try standard or URL-safe Base64 (padded or unpadded).
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(trimmed))
        .or_else(|_| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(trimmed))
        .ok()?;
    if decoded.len() != 16 {
        return None;
    }
    Some(
        decoded
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>(),
    )
}

pub fn decode_hex_16_bytes(hex: &str) -> Option<Vec<u8>> {
    if hex.len() != 32 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = Vec::with_capacity(16);
    for i in (0..32).step_by(2) {
        out.push(u8::from_str_radix(&hex[i..i + 2], 16).ok()?);
    }
    Some(out)
}

pub fn normalize_media_decryption_config(
    raw: &MediaDecryptionConfig,
) -> Result<Option<MediaDecryptionConfig>, String> {
    let mut cenc_keys = Vec::new();
    let mut seen_cenc = HashSet::new();
    for entry in &raw.cenc_keys {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            continue;
        }
        if cenc_keys.len() >= MAX_CENC_KEYS {
            break;
        }
        let normalized = if let Some((left, right)) = trimmed.split_once(':') {
            let kid = normalize_16_byte_hex(left).ok_or_else(|| {
                "Invalid decryption key format: KID must be 16-byte HEX or Base64".to_string()
            })?;
            let key = normalize_16_byte_hex(right).ok_or_else(|| {
                "Invalid decryption key format: KEY must be 16-byte HEX or Base64".to_string()
            })?;
            format!("{kid}:{key}")
        } else {
            normalize_16_byte_hex(trimmed).ok_or_else(|| {
                "Invalid decryption key format: expected 16-byte HEX/Base64 KEY or KID:KEY"
                    .to_string()
            })?
        };
        if seen_cenc.insert(normalized.clone()) {
            cenc_keys.push(normalized);
        }
    }

    let hls_key = match raw.hls_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(value) => Some(normalize_16_byte_hex(value).ok_or_else(|| {
            "Invalid HLS AES-128 key: expected 16-byte HEX or Base64".to_string()
        })?),
        None => None,
    };

    let hls_iv = match raw.hls_iv.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(value) => {
            if hls_key.is_none() {
                return Err("HLS IV requires a custom HLS AES-128 key".to_string());
            }
            Some(normalize_16_byte_hex(value).ok_or_else(|| {
                "Invalid HLS IV: expected 16-byte HEX or Base64".to_string()
            })?)
        }
        None => None,
    };

    let normalized = MediaDecryptionConfig {
        cenc_keys,
        hls_key,
        hls_iv,
    };
    if normalized.is_empty() {
        Ok(None)
    } else {
        Ok(Some(normalized))
    }
}

/// Build FFmpeg `mov` demuxer input options (`-decryption_key` and/or
/// `-decryption_keys`) for a validated `MediaDecryptionConfig`.
pub fn build_ffmpeg_cenc_input_args(config: &MediaDecryptionConfig) -> Vec<String> {
    let mut default_key: Option<String> = None;
    let mut kid_pairs: Vec<String> = Vec::new();
    for entry in &config.cenc_keys {
        if let Some((kid, key)) = entry.split_once(':') {
            kid_pairs.push(format!("{kid}={key}"));
        } else if default_key.is_none() {
            default_key = Some(entry.clone());
        }
    }
    let mut args = Vec::new();
    if let Some(key) = default_key {
        args.push("-decryption_key".to_string());
        args.push(key);
    }
    if !kid_pairs.is_empty() {
        args.push("-decryption_keys".to_string());
        args.push(kid_pairs.join(","));
    }
    args
}

pub fn normalize_subtitle_langs(langs: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut normalized = Vec::new();
    for raw in langs {
        let Some(lang) = sanitize_subtitle_lang(raw) else {
            continue;
        };
        let key = lang.to_ascii_lowercase();
        if seen.insert(key) {
            normalized.push(lang);
            if normalized.len() >= MAX_SUBTITLE_LANGS {
                break;
            }
        }
    }
    normalized
}

pub fn normalize_media_post_process_options(
    options: &MediaPostProcessOptions,
) -> MediaPostProcessOptions {
    let subtitle_langs = normalize_subtitle_langs(&options.subtitle_langs);
    let subtitle_mode = if subtitle_langs.is_empty() {
        MediaSubtitleMode::None
    } else {
        options.subtitle_mode
    };
    let effective_audio_ids = options.effective_audio_format_ids();
    let audio_format_id = if effective_audio_ids.len() == 1 {
        Some(effective_audio_ids[0].clone())
    } else {
        None
    };

    let parsed_start = options
        .time_range_start
        .as_deref()
        .and_then(sanitize_time_timestamp);
    let parsed_end = options
        .time_range_end
        .as_deref()
        .and_then(sanitize_time_timestamp);
    let (time_range_start, time_range_end) = match (parsed_start, parsed_end) {
        (Some((s_str, s_sec)), Some((e_str, e_sec))) if s_sec < e_sec => (Some(s_str), Some(e_str)),
        (Some((s_str, _)), None) => (Some(s_str), None),
        (None, Some((e_str, e_sec))) if e_sec > 0 => (None, Some(e_str)),
        _ => (None, None),
    };

    let live_record_limit_secs = options
        .live_record_limit_secs
        .filter(|secs| *secs >= 1 && *secs <= MAX_LIVE_RECORD_LIMIT_SECS);

    MediaPostProcessOptions {
        subtitle_mode,
        subtitle_format: options.subtitle_format,
        subtitle_langs,
        include_auto_subtitles: options.include_auto_subtitles
            && subtitle_mode != MediaSubtitleMode::None,
        audio_format_id,
        audio_format_ids: effective_audio_ids,
        embed_metadata: options.embed_metadata,
        embed_thumbnail: options.embed_thumbnail,
        embed_chapters: options.embed_chapters,
        sponsor_block: options.sponsor_block,
        time_range_start,
        time_range_end,
        live_from_start: options.live_from_start,
        live_record_limit_secs,
        wait_for_video: options.wait_for_video,
        hls_use_mpegts: options.hls_use_mpegts,
        strict_segments: options.strict_segments,
        append_url_params: options.append_url_params,
        hls_split_discontinuity: options.hls_split_discontinuity,
        ad_keywords: sanitize_ad_keywords(&options.ad_keywords),
        selected_dash_periods: sanitize_dash_period_ids(&options.selected_dash_periods),
    }
}

pub fn normalize_media_defaults(defaults: &MediaDefaults) -> MediaDefaults {
    let preferred_quality = match defaults.preferred_quality.trim() {
        "best" | "2160p" | "1440p" | "1080p" | "720p" | "480p" | "360p" | "audio" => {
            defaults.preferred_quality.trim().to_string()
        }
        _ => default_preferred_quality(),
    };
    let preferred_video_container = match defaults.preferred_video_container.trim() {
        "mkv" | "mp4" | "webm" => defaults.preferred_video_container.trim().to_string(),
        _ => default_preferred_video_container(),
    };
    let preferred_audio_format = match defaults.preferred_audio_format.trim() {
        "m4a" | "mp3" | "opus" => defaults.preferred_audio_format.trim().to_string(),
        _ => default_preferred_audio_format(),
    };

    let subtitle_langs = normalize_subtitle_langs(&defaults.subtitle_langs);
    MediaDefaults {
        preferred_quality,
        preferred_video_container,
        preferred_audio_format,
        subtitle_mode: defaults.subtitle_mode,
        subtitle_format: defaults.subtitle_format,
        subtitle_langs,
        include_auto_subtitles: defaults.include_auto_subtitles
            && defaults.subtitle_mode != MediaSubtitleMode::None,
        embed_metadata: defaults.embed_metadata,
        embed_thumbnail: defaults.embed_thumbnail,
        embed_chapters: defaults.embed_chapters,
        sponsor_block: defaults.sponsor_block,
        strict_segments: defaults.strict_segments,
        hls_use_mpegts_live: defaults.hls_use_mpegts_live,
    }
}

fn sanitize_remote_label(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|ch| !ch.is_control())
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}

fn subtitle_track_label(lang: &str, entries: Option<&Vec<serde_json::Value>>) -> String {
    if let Some(entries) = entries {
        for entry in entries {
            if let Some(name) = entry
                .get("name")
                .and_then(|value| value.as_str())
                .map(|value| sanitize_remote_label(value, 64))
                .filter(|name| !name.is_empty())
            {
                return name;
            }
        }
    }
    lang.to_string()
}

pub fn parse_media_subtitles(value: &serde_json::Value) -> Vec<MediaSubtitleTrack> {
    let mut manual_tracks = Vec::new();
    let mut seen_lower = HashSet::new();

    if let Some(subtitles) = value.get("subtitles").and_then(|v| v.as_object()) {
        for (raw_lang, entries) in subtitles {
            let Some(lang) = sanitize_subtitle_lang(raw_lang) else {
                continue;
            };
            let list = entries.as_array();
            if list.is_some_and(|items| items.is_empty()) {
                continue;
            }
            if seen_lower.insert(lang.to_ascii_lowercase()) {
                manual_tracks.push(MediaSubtitleTrack {
                    label: subtitle_track_label(&lang, list),
                    lang,
                    auto_generated: false,
                });
            }
        }
    }
    manual_tracks.sort_by(|left, right| {
        left.label
            .to_ascii_lowercase()
            .cmp(&right.label.to_ascii_lowercase())
            .then_with(|| left.lang.cmp(&right.lang))
    });

    let video_lang = value
        .get("language")
        .and_then(|v| v.as_str())
        .and_then(sanitize_subtitle_lang);

    let mut priority_auto = Vec::new();
    let mut other_auto = Vec::new();
    if let Some(auto_subs) = value.get("automatic_captions").and_then(|v| v.as_object()) {
        for (raw_lang, entries) in auto_subs {
            let Some(lang) = sanitize_subtitle_lang(raw_lang) else {
                continue;
            };
            let list = entries.as_array();
            if list.is_some_and(|items| items.is_empty()) {
                continue;
            }
            if !seen_lower.insert(lang.to_ascii_lowercase()) {
                continue;
            }
            let track = MediaSubtitleTrack {
                label: subtitle_track_label(&lang, list),
                lang: lang.clone(),
                auto_generated: true,
            };
            let is_video_lang = video_lang.as_deref().is_some_and(|vlang| {
                vlang.eq_ignore_ascii_case(&lang)
                    || lang
                        .to_ascii_lowercase()
                        .starts_with(&format!("{}-", vlang.to_ascii_lowercase()))
            });
            let is_priority = is_video_lang
                || PRIORITY_AUTO_SUB_LANGS
                    .iter()
                    .any(|candidate| candidate.eq_ignore_ascii_case(&lang));
            if is_priority {
                priority_auto.push(track);
            } else {
                other_auto.push(track);
            }
        }
    }

    priority_auto.sort_by(|left, right| {
        left.label
            .to_ascii_lowercase()
            .cmp(&right.label.to_ascii_lowercase())
            .then_with(|| left.lang.cmp(&right.lang))
    });
    other_auto.sort_by(|left, right| {
        left.label
            .to_ascii_lowercase()
            .cmp(&right.label.to_ascii_lowercase())
            .then_with(|| left.lang.cmp(&right.lang))
    });

    let mut combined = manual_tracks;
    combined.extend(priority_auto);
    combined.extend(other_auto);
    combined.truncate(MAX_RETURNED_SUBTITLE_TRACKS);
    combined
}

fn is_audio_only_format(format: &serde_json::Value) -> bool {
    let vcodec = format
        .get("vcodec")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("none");
    if !vcodec.eq_ignore_ascii_case("none") {
        return false;
    }
    let acodec_opt = format
        .get("acodec")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(acodec) = acodec_opt {
        return !acodec.eq_ignore_ascii_case("none");
    }
    // HLS `#EXT-X-MEDIA:TYPE=AUDIO` renditions frequently omit `CODECS`, so
    // yt-dlp sets `vcodec: "none"` and leaves `acodec` null/omitted while
    // exposing audio metadata (`audio_ext`, `language`, `protocol: m3u8*`, or
    // `resolution: "audio only"`).
    let resolution_is_audio = format
        .get("resolution")
        .and_then(|v| v.as_str())
        .is_some_and(|r| r.eq_ignore_ascii_case("audio only"));
    let audio_ext_present = format
        .get("audio_ext")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .is_some_and(|ext| !ext.is_empty() && !ext.eq_ignore_ascii_case("none"));
    let protocol_is_hls = format
        .get("protocol")
        .and_then(|v| v.as_str())
        .is_some_and(|p| p.to_ascii_lowercase().starts_with("m3u8"));
    let has_height = format
        .get("height")
        .and_then(|v| v.as_u64())
        .is_some_and(|h| h > 0);
    let ext = format
        .get("ext")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_storyboard_or_sub = matches!(ext.as_str(), "mhtml" | "vtt" | "srt" | "ttml" | "srv1" | "srv2" | "srv3" | "json3");
    !is_storyboard_or_sub
        && !has_height
        && (resolution_is_audio || audio_ext_present || (protocol_is_hls && format.get("vcodec").and_then(|v| v.as_str()).is_some_and(|v| v.eq_ignore_ascii_case("none"))))
}

fn clean_audio_codec_name(raw: Option<&str>) -> Option<&'static str> {
    let codec = raw?.trim().to_ascii_lowercase();
    if codec.is_empty() || codec == "none" {
        return None;
    }
    if codec.starts_with("mp4a") || codec.contains("aac") {
        Some("AAC")
    } else if codec.contains("opus") {
        Some("Opus")
    } else if codec.contains("vorbis") {
        Some("Vorbis")
    } else if codec.contains("mp3") {
        Some("MP3")
    } else if codec.contains("flac") {
        Some("FLAC")
    } else if codec.contains("ec-3") || codec.contains("eac3") {
        Some("E-AC-3")
    } else if codec.contains("ac-3") || codec.contains("ac3") {
        Some("AC-3")
    } else {
        None
    }
}

fn format_channels_label(channels: Option<u32>) -> Option<String> {
    match channels? {
        0 => None,
        1 => Some("1.0".to_string()),
        2 => Some("2.0".to_string()),
        6 => Some("5.1".to_string()),
        8 => Some("7.1".to_string()),
        n => Some(format!("{n}ch")),
    }
}

pub fn parse_media_audio_tracks(formats_arr: &[serde_json::Value]) -> Vec<MediaAudioTrack> {
    struct Candidate {
        track: MediaAudioTrack,
        score: f64,
    }

    let mut by_key: BTreeMap<String, Candidate> = BTreeMap::new();

    for format in formats_arr {
        if !is_audio_only_format(format) {
            continue;
        }
        let Some(format_id) = format
            .get("format_id")
            .and_then(|v| v.as_str())
            .and_then(sanitize_audio_format_id)
        else {
            continue;
        };
        let raw_language = format
            .get("language")
            .and_then(|v| v.as_str())
            .map(|value| sanitize_remote_label(value, 32))
            .filter(|lang| !lang.is_empty() && !lang.eq_ignore_ascii_case("und"));
        let format_note = format
            .get("format_note")
            .and_then(|v| v.as_str())
            .map(|value| sanitize_remote_label(value, 48))
            .unwrap_or_default();
        let lower_note = format_note.to_ascii_lowercase();
        let is_original = lower_note.contains("original")
            || format
                .get("language_preference")
                .and_then(|v| v.as_i64())
                .is_some_and(|pref| pref >= 10);
        let is_descriptive =
            lower_note.contains("descriptive") || lower_note.contains("audio description");
        let is_commentary = lower_note.contains("commentary");
        let channels = format
            .get("audio_channels")
            .and_then(|v| v.as_u64())
            .and_then(|c| u32::try_from(c).ok())
            .filter(|c| *c > 0 && *c <= 32);

        // If a generic HLS/DASH manifest omits `language` (or sets `und`),
        // retain the track when it carries a meaningful note/format_id or
        // distinct channel layout (e.g. surround 5.1 vs stereo).
        let language = match raw_language {
            Some(lang) => lang,
            None => {
                if !format_note.is_empty()
                    && !matches!(
                        lower_note.as_str(),
                        "default" | "medium" | "low" | "high" | "ultralow" | "drc"
                    )
                {
                    format_note.clone()
                } else if channels.is_some() {
                    format!("Audio ({})", format_id)
                } else {
                    continue;
                }
            }
        };

        let ext = format
            .get("ext")
            .and_then(|v| v.as_str())
            .map(|value| sanitize_remote_label(value, 16))
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "m4a".to_string());
        let abr = format
            .get("abr")
            .and_then(|v| v.as_f64())
            .or_else(|| format.get("tbr").and_then(|v| v.as_f64()))
            .filter(|value| value.is_finite() && *value > 0.0);
        let codec_label = clean_audio_codec_name(format.get("acodec").and_then(|v| v.as_str()));

        let role_bucket = if is_descriptive {
            "desc"
        } else if is_commentary {
            "commentary"
        } else {
            "main"
        };
        let channel_bucket = match channels {
            Some(c) if c >= 6 => format!("{c}ch"),
            _ => "std".to_string(),
        };
        let group_key = format!(
            "{}:{}:{}",
            language.to_ascii_lowercase(),
            role_bucket,
            channel_bucket
        );
        let score = abr.unwrap_or(0.0)
            + if ext.eq_ignore_ascii_case("m4a") { 1.0 } else { 0.0 }
            + if is_original { 1000.0 } else { 0.0 };

        let mut parts = vec![language.clone()];
        if is_original {
            parts.push("original".to_string());
        } else if is_descriptive {
            parts.push("descriptive".to_string());
        } else if is_commentary {
            parts.push("commentary".to_string());
        } else if !format_note.is_empty()
            && !format_note.eq_ignore_ascii_case(&language)
            && !format_note.eq_ignore_ascii_case("default")
            && !format_note.eq_ignore_ascii_case("medium")
            && !format_note.eq_ignore_ascii_case("low")
            && !format_note.eq_ignore_ascii_case("high")
        {
            parts.push(format_note);
        }
        let mut tech = Vec::new();
        if let Some(codec) = codec_label {
            tech.push(codec.to_string());
        }
        if let Some(ch_label) = format_channels_label(channels) {
            tech.push(ch_label);
        }
        if let Some(rate) = abr {
            tech.push(format!("{}k", rate.round() as u64));
        }
        let label = if tech.is_empty() {
            parts.join(" · ")
        } else {
            format!("{} ({})", parts.join(" · "), tech.join(" "))
        };

        let track = MediaAudioTrack {
            format_id,
            language: language.to_string(),
            label,
            ext,
            abr,
            is_default: is_original,
            channels,
        };

        let existing_default = by_key.get(&group_key).is_some_and(|item| item.track.is_default);
        let replace = by_key
            .get(&group_key)
            .is_none_or(|existing| score > existing.score);
        if replace {
            let mut merged_track = track;
            if existing_default {
                merged_track.is_default = true;
            }
            by_key.insert(group_key, Candidate { track: merged_track, score });
        } else if is_original {
            if let Some(existing) = by_key.get_mut(&group_key) {
                existing.track.is_default = true;
            }
        }
    }

    if by_key.len() < 2 {
        return Vec::new();
    }

    let mut tracks: Vec<MediaAudioTrack> = by_key.into_values().map(|item| item.track).collect();
    tracks.sort_by(|left, right| {
        right
            .is_default
            .cmp(&left.is_default)
            .then_with(|| {
                left.language
                    .to_ascii_lowercase()
                    .cmp(&right.language.to_ascii_lowercase())
            })
            .then_with(|| left.label.cmp(&right.label))
    });
    tracks
}

pub fn is_audio_only_filename(safe_filename: &str) -> bool {
    let lower = safe_filename.to_ascii_lowercase();
    [".mp3", ".m4a", ".opus", ".flac", ".aac", ".wav", ".alac", ".ogg"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn filename_extension_lower(safe_filename: &str) -> Option<String> {
    std::path::Path::new(safe_filename)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
}

pub fn known_media_container_ext(safe_filename: &str) -> Option<&'static str> {
    match filename_extension_lower(safe_filename).as_deref() {
        Some("mkv") => Some("mkv"),
        Some("mp4") => Some("mp4"),
        Some("m4v") => Some("m4v"),
        Some("mov") => Some("mov"),
        Some("webm") => Some("webm"),
        Some("mp3") => Some("mp3"),
        Some("m4a") => Some("m4a"),
        Some("mka") => Some("mka"),
        Some("opus") => Some("opus"),
        Some("ogg") => Some("ogg"),
        Some("flac") => Some("flac"),
        Some("aac") => Some("aac"),
        Some("wav") => Some("wav"),
        Some("alac") => Some("alac"),
        Some("avi") => Some("avi"),
        Some("flv") => Some("flv"),
        Some("ts") => Some("ts"),
        _ => None,
    }
}

fn supports_embedded_subtitles(safe_filename: &str) -> bool {
    match known_media_container_ext(safe_filename) {
        None | Some("mkv" | "mp4" | "webm") => true,
        _ => false,
    }
}

fn supports_embedded_thumbnail(safe_filename: &str) -> bool {
    match known_media_container_ext(safe_filename) {
        None | Some("mp3" | "mkv" | "mka" | "ogg" | "opus" | "flac" | "m4a" | "mp4" | "m4v" | "mov") => true,
        _ => false,
    }
}

pub fn apply_preferred_audio_formats(
    format_selector: &str,
    safe_filename: &str,
    audio_format_ids: &[String],
) -> String {
    let clean_ids: Vec<String> = audio_format_ids
        .iter()
        .filter_map(|raw| sanitize_audio_format_id(raw))
        .take(MAX_AUDIO_TRACK_SELECTIONS)
        .collect();
    if clean_ids.is_empty() {
        return format_selector.to_string();
    }
    let trimmed = format_selector.trim();
    if is_audio_only_filename(safe_filename) {
        let primary_audio = &clean_ids[0];
        return if trimmed.is_empty() {
            format!("{primary_audio}/bestaudio")
        } else {
            format!("{primary_audio}/{trimmed}")
        };
    }
    let joined_audio = clean_ids.join("+");
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("best") {
        return format!("bestvideo+{joined_audio}/best");
    }
    let primary = trimmed.split('/').next().unwrap_or(trimmed).trim();
    let unwrapped = primary
        .strip_prefix('(')
        .and_then(|s| s.strip_suffix(')'))
        .map(str::trim)
        .unwrap_or(primary);
    if unwrapped.is_empty() {
        return format_selector.to_string();
    }
    if !unwrapped.contains('+') {
        // When the user picked multiple explicit audio tracks alongside a
        // standalone video format_id (e.g. from "All stream tracks"), allow
        // combining video+audio tracks directly; keep single-track legacy
        // behavior for progressive muxed formats when only 1 audio track was
        // requested unless format_selector already uses `+`.
        return if clean_ids.len() >= 2 {
            format!("{unwrapped}+{joined_audio}/{trimmed}")
        } else {
            format_selector.to_string()
        };
    }
    let video_part = unwrapped.split('+').next().unwrap_or(unwrapped).trim();
    if video_part.is_empty() {
        return format_selector.to_string();
    }
    format!("{video_part}+{joined_audio}/{trimmed}")
}

#[allow(dead_code)]
pub fn apply_preferred_audio_format(
    format_selector: &str,
    safe_filename: &str,
    audio_format_id: Option<&str>,
) -> String {
    let ids = audio_format_id
        .and_then(sanitize_audio_format_id)
        .into_iter()
        .collect::<Vec<_>>();
    apply_preferred_audio_formats(format_selector, safe_filename, &ids)
}

pub fn build_media_post_process_args(
    options: &MediaPostProcessOptions,
    safe_filename: &str,
) -> Vec<String> {
    let normalized = normalize_media_post_process_options(options);
    let ext = known_media_container_ext(safe_filename);
    let mut args = Vec::new();

    let is_subtitle_only = normalized.subtitle_mode == MediaSubtitleMode::Only
        && !normalized.subtitle_langs.is_empty();

    if normalized.subtitle_mode != MediaSubtitleMode::None && !normalized.subtitle_langs.is_empty() {
        let joined_langs = normalized.subtitle_langs.join(",");
        match normalized.subtitle_mode {
            MediaSubtitleMode::Embed if supports_embedded_subtitles(safe_filename) => {
                args.push("--write-subs".to_string());
                if normalized.include_auto_subtitles {
                    args.push("--write-auto-subs".to_string());
                }
                args.push("--sub-langs".to_string());
                args.push(joined_langs);
                if ext == Some("webm") {
                    args.push("--sub-format".to_string());
                    args.push("vtt".to_string());
                }
                args.push("--embed-subs".to_string());
            }
            MediaSubtitleMode::Sidecar | MediaSubtitleMode::Only => {
                if is_subtitle_only {
                    args.push("--skip-download".to_string());
                }
                args.push("--write-subs".to_string());
                if normalized.include_auto_subtitles {
                    args.push("--write-auto-subs".to_string());
                }
                args.push("--sub-langs".to_string());
                args.push(joined_langs);
                match normalized.subtitle_format {
                    MediaSubtitleFormat::Srt => {
                        args.push("--sub-format".to_string());
                        args.push("srt/vtt/best".to_string());
                    }
                    MediaSubtitleFormat::Vtt => {
                        args.push("--sub-format".to_string());
                        args.push("vtt/srt/best".to_string());
                    }
                    MediaSubtitleFormat::Original => {}
                }
            }
            _ => {}
        }
    }

    if is_subtitle_only {
        return args;
    }

    if normalized.audio_format_ids.len() >= 2 && !is_audio_only_filename(safe_filename) {
        args.push("--audio-multistreams".to_string());
    }

    if normalized.time_range_start.is_some() || normalized.time_range_end.is_some() {
        let start = normalized.time_range_start.as_deref().unwrap_or("00:00");
        let end = normalized.time_range_end.as_deref().unwrap_or("inf");
        args.push("--download-sections".to_string());
        args.push(format!("*{start}-{end}"));
    }

    if normalized.live_from_start {
        args.push("--live-from-start".to_string());
    }
    if normalized.wait_for_video {
        args.push("--wait-for-video".to_string());
        args.push("15-60".to_string());
    }
    if normalized.hls_use_mpegts {
        args.push("--hls-use-mpegts".to_string());
    }
    if normalized.strict_segments {
        args.push("--abort-on-unavailable-fragments".to_string());
    }
    if normalized.hls_split_discontinuity {
        args.push("--hls-split-discontinuity".to_string());
    }

    if normalized.embed_metadata {
        args.push("--embed-metadata".to_string());
        if !normalized.embed_chapters && normalized.sponsor_block != SponsorBlockMode::Mark {
            args.push("--no-embed-chapters".to_string());
        }
    }
    if normalized.embed_thumbnail && supports_embedded_thumbnail(safe_filename) {
        args.push("--embed-thumbnail".to_string());
    }
    if normalized.embed_chapters {
        args.push("--embed-chapters".to_string());
    }
    match normalized.sponsor_block {
        SponsorBlockMode::Off => {}
        SponsorBlockMode::Mark => {
            args.push("--sponsorblock-mark".to_string());
            args.push("all".to_string());
        }
        SponsorBlockMode::Remove => {
            args.push("--sponsorblock-remove".to_string());
            args.push("sponsor,selfpromo,interaction".to_string());
        }
    }

    args
}

fn normalize_vtt_timestamp_to_srt(raw: &str) -> Option<String> {
    let token = raw.split_whitespace().next()?.trim();
    let (time_part, millis_part) = token.split_once('.')?;
    if millis_part.len() != 3 || !millis_part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let parts: Vec<&str> = time_part.split(':').collect();
    let (h, m, s) = match parts.as_slice() {
        [m, s] => ("00", *m, *s),
        [h, m, s] => (*h, *m, *s),
        _ => return None,
    };
    if !h.bytes().all(|b| b.is_ascii_digit())
        || !m.bytes().all(|b| b.is_ascii_digit())
        || !s.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some(format!("{h:0>2}:{m:0>2}:{s:0>2},{millis_part}"))
}

fn strip_vtt_inline_tags(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut in_tag = false;
    for ch in line.chars() {
        if ch == '<' {
            in_tag = true;
            continue;
        }
        if in_tag {
            if ch == '>' {
                in_tag = false;
            }
            continue;
        }
        out.push(ch);
    }
    out
}

/// Convert a WebVTT subtitle document to SubRip (`.srt`) natively in Rust
/// without requiring FFmpeg subtitle encoders (which Firelink's minimal LGPL
/// FFmpeg build omits).
pub fn convert_webvtt_to_srt(vtt: &str) -> String {
    let normalized = vtt.trim_start_matches('\u{feff}').replace("\r\n", "\n").replace('\r', "\n");
    let mut output = String::new();
    let mut cue_index: usize = 0;

    for raw_block in normalized.split("\n\n") {
        let lines: Vec<&str> = raw_block
            .lines()
            .map(str::trim_end)
            .filter(|line| !line.trim().is_empty())
            .collect();
        if lines.is_empty() {
            continue;
        }
        let first = lines[0].trim();
        if first.starts_with("WEBVTT")
            || first.starts_with("NOTE")
            || first.starts_with("STYLE")
            || first.starts_with("REGION")
        {
            continue;
        }
        let Some(timing_idx) = lines.iter().position(|line| line.contains("-->")) else {
            continue;
        };
        let timing_line = lines[timing_idx];
        let Some((raw_start, raw_rest)) = timing_line.split_once("-->") else {
            continue;
        };
        let Some(start) = normalize_vtt_timestamp_to_srt(raw_start.trim()) else {
            continue;
        };
        let Some(end) = normalize_vtt_timestamp_to_srt(raw_rest.trim()) else {
            continue;
        };
        let payload_lines: Vec<String> = lines[timing_idx + 1..]
            .iter()
            .map(|line| strip_vtt_inline_tags(line))
            .filter(|line| !line.trim().is_empty())
            .collect();
        if payload_lines.is_empty() {
            continue;
        }
        cue_index += 1;
        if !output.is_empty() {
            output.push('\n');
        }
        output.push_str(&format!("{cue_index}\n{start} --> {end}\n"));
        for text_line in payload_lines {
            output.push_str(&text_line);
            output.push('\n');
        }
    }
    output
}

/// Convert a SubRip (`.srt`) subtitle document to WebVTT (`.vtt`) natively.
pub fn convert_srt_to_webvtt(srt: &str) -> String {
    let normalized = srt.trim_start_matches('\u{feff}').replace("\r\n", "\n").replace('\r', "\n");
    let mut output = String::from("WEBVTT\n\n");
    let mut wrote_any = false;

    for raw_block in normalized.split("\n\n") {
        let lines: Vec<&str> = raw_block
            .lines()
            .map(str::trim_end)
            .filter(|line| !line.trim().is_empty())
            .collect();
        if lines.is_empty() {
            continue;
        }
        let Some(timing_idx) = lines.iter().position(|line| line.contains("-->")) else {
            continue;
        };
        let timing_line = lines[timing_idx].replace(',', ".");
        let payload_lines = &lines[timing_idx + 1..];
        if payload_lines.is_empty() {
            continue;
        }
        if wrote_any {
            output.push('\n');
        }
        output.push_str(&timing_line);
        output.push('\n');
        for text_line in payload_lines {
            output.push_str(text_line);
            output.push('\n');
        }
        wrote_any = true;
    }
    output
}

/// Post-process downloaded sidecar/subtitle-only files matching `stem` in
/// `resolved_dest` into the user-requested `.srt` or `.vtt` format natively.
pub fn convert_downloaded_subtitle_files(
    resolved_dest: &std::path::Path,
    stem: &str,
    target: MediaSubtitleFormat,
) -> Vec<std::path::PathBuf> {
    if target == MediaSubtitleFormat::Original || stem.trim().is_empty() {
        return Vec::new();
    }
    let prefix = format!("{stem}.");
    let mut converted_paths = Vec::new();
    let Ok(entries) = std::fs::read_dir(resolved_dest) else {
        return converted_paths;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with(&prefix) {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase());
        match (target, ext.as_deref()) {
            (MediaSubtitleFormat::Srt, Some("vtt")) => {
                if let Ok(content) = std::fs::read_to_string(&path) {
                    let converted = convert_webvtt_to_srt(&content);
                    if !converted.trim().is_empty() {
                        let target_path = path.with_extension("srt");
                        if std::fs::write(&target_path, converted).is_ok() {
                            if target_path != path {
                                let _ = std::fs::remove_file(&path);
                            }
                            converted_paths.push(target_path);
                        }
                    }
                }
            }
            (MediaSubtitleFormat::Vtt, Some("srt")) => {
                if let Ok(content) = std::fs::read_to_string(&path) {
                    let converted = convert_srt_to_webvtt(&content);
                    if converted.contains("-->") {
                        let target_path = path.with_extension("vtt");
                        if std::fs::write(&target_path, converted).is_ok() {
                            if target_path != path {
                                let _ = std::fs::remove_file(&path);
                            }
                            converted_paths.push(target_path);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    converted_paths
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sanitizes_subtitle_languages_and_rejects_flag_injection() {
        assert_eq!(sanitize_subtitle_lang("en-US"), Some("en-US".to_string()));
        assert_eq!(sanitize_subtitle_lang("zh_Hans"), Some("zh_Hans".to_string()));
        assert_eq!(sanitize_subtitle_lang("live_chat"), None);
        assert_eq!(sanitize_subtitle_lang("--exec"), None);
        assert_eq!(sanitize_subtitle_lang("en,fr"), None);
        assert_eq!(sanitize_subtitle_lang("en;rm"), None);
    }

    #[test]
    fn parses_manual_and_auto_subtitles_deduplicated() {
        let payload = json!({
            "language": "en",
            "subtitles": {
                "en": [{"ext": "vtt", "name": "English"}],
                "fa": [{"ext": "vtt", "name": "Persian"}],
                "live_chat": [{"ext": "json"}]
            },
            "automatic_captions": {
                "en": [{"ext": "vtt", "name": "English (auto)"}],
                "es": [{"ext": "vtt", "name": "Spanish"}]
            }
        });
        let tracks = parse_media_subtitles(&payload);
        assert_eq!(tracks.len(), 3);
        assert_eq!(tracks[0].lang, "en");
        assert!(!tracks[0].auto_generated);
        assert_eq!(tracks[1].lang, "fa");
        assert!(!tracks[1].auto_generated);
        assert_eq!(tracks[2].lang, "es");
        assert!(tracks[2].auto_generated);
    }

    #[test]
    fn parses_multi_audio_tracks_only_when_multiple_languages_exist() {
        let single = vec![
            json!({"format_id": "140", "vcodec": "none", "acodec": "mp4a.40.2", "ext": "m4a", "language": "en", "language_preference": -1, "abr": 128.0}),
            json!({"format_id": "251", "vcodec": "none", "acodec": "opus", "ext": "webm", "language": "en", "language_preference": 10, "format_note": "English original", "abr": 160.0}),
        ];
        assert!(parse_media_audio_tracks(&single).is_empty());

        let multi = vec![
            json!({"format_id": "140-drc", "vcodec": "none", "acodec": "mp4a.40.2", "ext": "m4a", "language": "en", "format_note": "English original", "abr": 128.0}),
            json!({"format_id": "140-es", "vcodec": "none", "acodec": "mp4a.40.2", "ext": "m4a", "language": "es", "format_note": "Spanish dubbed", "abr": 128.0}),
        ];
        let parsed = parse_media_audio_tracks(&multi);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].language, "en");
        assert!(parsed[0].is_default);
        assert_eq!(parsed[1].language, "es");
    }

    #[test]
    fn parses_hls_audio_renditions_when_acodec_is_omitted_and_preserves_surround() {
        let hls = vec![
            json!({"format_id": "aud-English", "vcodec": "none", "protocol": "m3u8_native", "language": "en"}),
            json!({"format_id": "aud-Japanese", "vcodec": "none", "protocol": "m3u8_native", "language": "ja"}),
            json!({"format_id": "500", "vcodec": "avc1.64001f", "acodec": "none", "height": 720}),
        ];
        let parsed = parse_media_audio_tracks(&hls);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].format_id, "aud-English");
        assert_eq!(parsed[1].format_id, "aud-Japanese");

        let surround = vec![
            json!({"format_id": "a-20", "vcodec": "none", "acodec": "mp4a.40.2", "language": "en", "audio_channels": 2, "abr": 128.0}),
            json!({"format_id": "a-51", "vcodec": "none", "acodec": "ec-3", "language": "en", "audio_channels": 6, "abr": 384.0}),
        ];
        let surround_parsed = parse_media_audio_tracks(&surround);
        assert_eq!(surround_parsed.len(), 2);
        assert!(surround_parsed.iter().any(|t| t.channels == Some(6) && t.label.contains("5.1")));
    }

    #[test]
    fn validates_time_ranges_and_decryption_keys() {
        assert_eq!(sanitize_time_timestamp("05:30"), Some(("05:30".into(), 330)));
        assert_eq!(sanitize_time_timestamp("1:02:03"), Some(("01:02:03".into(), 3723)));
        assert_eq!(sanitize_time_timestamp("05:99"), None);
        assert_eq!(sanitize_time_timestamp("bad"), None);

        let key_hex = "76A6C65C5EA762046BD749A2E632CCBB";
        let kid_hex = "A7E61C373E219033C21091FA607BF3B8";
        let b64_key = base64::engine::general_purpose::STANDARD
            .encode(decode_hex_16_bytes(&key_hex.to_ascii_lowercase()).unwrap());
        let cfg = normalize_media_decryption_config(&MediaDecryptionConfig {
            cenc_keys: vec![format!("{kid_hex}:{b64_key}")],
            hls_key: Some(format!("0x{key_hex}")),
            hls_iv: Some("00000000000000000000000000000001".into()),
        })
        .unwrap()
        .unwrap();
        assert_eq!(
            cfg.cenc_keys,
            vec![format!(
                "{}:{}",
                kid_hex.to_ascii_lowercase(),
                key_hex.to_ascii_lowercase()
            )]
        );
        assert_eq!(cfg.hls_key.as_deref(), Some("76a6c65c5ea762046bd749a2e632ccbb"));
        assert_eq!(
            build_ffmpeg_cenc_input_args(&cfg),
            vec![
                "-decryption_keys".to_string(),
                format!(
                    "{}={}",
                    kid_hex.to_ascii_lowercase(),
                    key_hex.to_ascii_lowercase()
                )
            ]
        );
        assert!(normalize_media_decryption_config(&MediaDecryptionConfig {
            cenc_keys: vec!["not-a-valid-key".into()],
            ..Default::default()
        })
        .is_err());
    }

    #[test]
    fn builds_safe_post_process_args_for_video_and_audio() {
        let options = MediaPostProcessOptions {
            subtitle_mode: MediaSubtitleMode::Embed,
            subtitle_langs: vec!["en".into(), "--bad".into(), "fa".into()],
            include_auto_subtitles: true,
            audio_format_id: Some("140-es".into()),
            embed_metadata: true,
            embed_thumbnail: true,
            embed_chapters: true,
            sponsor_block: SponsorBlockMode::Mark,
            ..Default::default()
        };
        let video_args = build_media_post_process_args(&options, "video.mkv");
        assert_eq!(
            video_args,
            vec![
                "--write-subs",
                "--write-auto-subs",
                "--sub-langs",
                "en,fa",
                "--embed-subs",
                "--embed-metadata",
                "--embed-thumbnail",
                "--embed-chapters",
                "--sponsorblock-mark",
                "all",
            ]
        );

        let webm_args = build_media_post_process_args(&options, "video.webm");
        assert!(!webm_args.contains(&"--embed-thumbnail".to_string()));
        assert!(webm_args.contains(&"--sub-format".to_string()));
        assert!(webm_args.contains(&"vtt".to_string()));
        assert!(!webm_args.contains(&"vtt/best".to_string()));

        let aac_args = build_media_post_process_args(&options, "song.aac");
        assert!(!aac_args.contains(&"--embed-thumbnail".to_string()));

        let metadata_only = MediaPostProcessOptions {
            embed_metadata: true,
            embed_chapters: false,
            ..Default::default()
        };
        assert_eq!(
            build_media_post_process_args(&metadata_only, "video.mkv"),
            vec!["--embed-metadata", "--no-embed-chapters"]
        );

        let sponsor_mark_no_chapters = MediaPostProcessOptions {
            embed_metadata: false,
            embed_chapters: false,
            sponsor_block: SponsorBlockMode::Mark,
            ..Default::default()
        };
        let sponsor_mark_args = build_media_post_process_args(&sponsor_mark_no_chapters, "video.mkv");
        assert!(sponsor_mark_args.contains(&"--sponsorblock-mark".to_string()));
        assert!(!sponsor_mark_args.contains(&"--no-embed-chapters".to_string()));

        // Multi-audio + time range + live + strict segments + subtitle-only
        let advanced = MediaPostProcessOptions {
            audio_format_ids: vec!["a1".into(), "a2".into()],
            time_range_start: Some("01:00".into()),
            time_range_end: Some("05:30".into()),
            strict_segments: true,
            hls_use_mpegts: true,
            live_from_start: true,
            wait_for_video: true,
            hls_split_discontinuity: true,
            ..Default::default()
        };
        let adv_args = build_media_post_process_args(&advanced, "stream.mkv");
        assert!(adv_args.contains(&"--audio-multistreams".to_string()));
        assert!(adv_args.contains(&"--download-sections".to_string()));
        assert!(adv_args.contains(&"*01:00-05:30".to_string()));
        assert!(adv_args.contains(&"--abort-on-unavailable-fragments".to_string()));
        assert!(adv_args.contains(&"--live-from-start".to_string()));
        assert!(adv_args.contains(&"--wait-for-video".to_string()));
        assert!(adv_args.contains(&"--hls-use-mpegts".to_string()));
        assert!(adv_args.contains(&"--hls-split-discontinuity".to_string()));
        assert_eq!(
            apply_preferred_audio_formats("137+140", "stream.mkv", &advanced.audio_format_ids),
            "137+a1+a2/137+140"
        );

        let sub_only = MediaPostProcessOptions {
            subtitle_mode: MediaSubtitleMode::Only,
            subtitle_format: MediaSubtitleFormat::Vtt,
            subtitle_langs: vec!["en".into()],
            embed_metadata: true,
            ..Default::default()
        };
        assert_eq!(
            build_media_post_process_args(&sub_only, "clip.mkv"),
            vec!["--skip-download", "--write-subs", "--sub-langs", "en", "--sub-format", "vtt/srt/best"]
        );

        let srt = convert_webvtt_to_srt(
            "WEBVTT\n\nNOTE comment\n\n00:01.250 --> 00:03.500 align:start\n<c>Hello</c> world\n\n01:02:03.000 --> 01:02:05.500\nSecond cue\n",
        );
        assert!(srt.contains("1\n00:00:01,250 --> 00:00:03,500\nHello world\n"));
        assert!(srt.contains("2\n01:02:03,000 --> 01:02:05,500\nSecond cue\n"));
        let vtt_roundtrip = convert_srt_to_webvtt(&srt);
        assert!(vtt_roundtrip.starts_with("WEBVTT\n\n"));
        assert!(vtt_roundtrip.contains("00:00:01.250 --> 00:00:03.500\nHello world\n"));
        assert!(vtt_roundtrip.contains("01:02:03.000 --> 01:02:05.500\nSecond cue\n"));

        // Reject wildcard "all" subtitle language, handle dot-in-title names,
        // and normalize include_auto_subtitles when subtitles are disabled.
        assert_eq!(sanitize_subtitle_lang("all"), None);
        assert_eq!(sanitize_subtitle_lang("ALL"), None);
        let dot_title_args = build_media_post_process_args(&options, "Episode 1.2");
        assert!(dot_title_args.contains(&"--embed-thumbnail".to_string()));
        assert!(dot_title_args.contains(&"--embed-subs".to_string()));

        let normalized_defaults = normalize_media_defaults(&MediaDefaults {
            subtitle_mode: MediaSubtitleMode::None,
            subtitle_langs: vec!["en".into(), "all".into()],
            include_auto_subtitles: true,
            ..Default::default()
        });
        assert!(!normalized_defaults.include_auto_subtitles);
        assert_eq!(normalized_defaults.subtitle_langs, vec!["en".to_string()]);

        let audio_args = build_media_post_process_args(&options, "song.mp3");
        assert!(!audio_args.contains(&"--embed-subs".to_string()));
        assert!(audio_args.contains(&"--embed-thumbnail".to_string()));
        assert!(audio_args.contains(&"--embed-metadata".to_string()));

        assert_eq!(
            apply_preferred_audio_format("137+140", "video.mkv", Some("140-es")),
            "137+140-es/137+140"
        );
        assert_eq!(
            apply_preferred_audio_format("(137+140)/best", "video.mkv", Some("140-es")),
            "137+140-es/(137+140)/best"
        );
        assert_eq!(
            apply_preferred_audio_format("best", "video.mkv", Some("140-es")),
            "bestvideo+140-es/best"
        );
        assert_eq!(
            apply_preferred_audio_format("", "video.mkv", Some("140-es")),
            "bestvideo+140-es/best"
        );
        assert_eq!(
            apply_preferred_audio_format("18", "video.mp4", Some("140-es")),
            "18"
        );
        assert_eq!(
            apply_preferred_audio_format("140", "song.m4a", Some("140-es")),
            "140-es/140"
        );
    }
}
