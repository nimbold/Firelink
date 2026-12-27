use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use ts_rs::TS;

pub const MAX_SUBTITLE_LANGS: usize = 10;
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
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, Default, PartialEq, Eq, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = "../../src/bindings/")]
pub enum MediaSubtitleMode {
    #[default]
    None,
    Embed,
    Sidecar,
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

#[derive(Debug, Serialize, Deserialize, Clone, Default, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/bindings/")]
pub struct MediaPostProcessOptions {
    #[serde(default)]
    pub subtitle_mode: MediaSubtitleMode,
    #[serde(default)]
    pub subtitle_langs: Vec<String>,
    #[serde(default)]
    pub include_auto_subtitles: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub audio_format_id: Option<String>,
    #[serde(default)]
    pub embed_metadata: bool,
    #[serde(default)]
    pub embed_thumbnail: bool,
    #[serde(default)]
    pub embed_chapters: bool,
    #[serde(default)]
    pub sponsor_block: SponsorBlockMode,
}

impl MediaPostProcessOptions {
    pub fn is_noop(&self) -> bool {
        self.subtitle_mode == MediaSubtitleMode::None
            && self.audio_format_id.is_none()
            && !self.embed_metadata
            && !self.embed_thumbnail
            && !self.embed_chapters
            && self.sponsor_block == SponsorBlockMode::Off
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
}

impl Default for MediaDefaults {
    fn default() -> Self {
        Self {
            preferred_quality: default_preferred_quality(),
            preferred_video_container: default_preferred_video_container(),
            preferred_audio_format: default_preferred_audio_format(),
            subtitle_mode: MediaSubtitleMode::None,
            subtitle_langs: Vec::new(),
            include_auto_subtitles: false,
            embed_metadata: false,
            embed_thumbnail: false,
            embed_chapters: false,
            sponsor_block: SponsorBlockMode::Off,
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
    let audio_format_id = options
        .audio_format_id
        .as_deref()
        .and_then(sanitize_audio_format_id);

    MediaPostProcessOptions {
        subtitle_mode,
        subtitle_langs,
        include_auto_subtitles: options.include_auto_subtitles && subtitle_mode != MediaSubtitleMode::None,
        audio_format_id,
        embed_metadata: options.embed_metadata,
        embed_thumbnail: options.embed_thumbnail,
        embed_chapters: options.embed_chapters,
        sponsor_block: options.sponsor_block,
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
        subtitle_langs,
        include_auto_subtitles: defaults.include_auto_subtitles
            && defaults.subtitle_mode != MediaSubtitleMode::None,
        embed_metadata: defaults.embed_metadata,
        embed_thumbnail: defaults.embed_thumbnail,
        embed_chapters: defaults.embed_chapters,
        sponsor_block: defaults.sponsor_block,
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
            let is_video_lang = video_lang
                .as_deref()
                .is_some_and(|vlang| vlang.eq_ignore_ascii_case(&lang) || lang.to_ascii_lowercase().starts_with(&format!("{}-", vlang.to_ascii_lowercase())));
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
    let acodec = format
        .get("acodec")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("none");
    vcodec.eq_ignore_ascii_case("none")
        && !acodec.is_empty()
        && !acodec.eq_ignore_ascii_case("none")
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
        let Some(language) = raw_language else {
            continue;
        };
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
        let is_descriptive = lower_note.contains("descriptive") || lower_note.contains("audio description");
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

        let group_key = format!(
            "{}:{}",
            language.to_ascii_lowercase(),
            if is_descriptive { "desc" } else { "main" }
        );
        let score = abr.unwrap_or(0.0)
            + if ext.eq_ignore_ascii_case("m4a") { 1.0 } else { 0.0 }
            + if is_original { 1000.0 } else { 0.0 };

        let mut parts = vec![language.clone()];
        if is_original {
            parts.push("original".to_string());
        } else if is_descriptive {
            parts.push("descriptive".to_string());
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
            .then_with(|| left.language.to_ascii_lowercase().cmp(&right.language.to_ascii_lowercase()))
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
        // Non-media or missing extensions remux to MKV when a format selector
        // is active, matching `media_format_and_container_args`.
        None | Some("mkv" | "mp4" | "webm") => true,
        _ => false,
    }
}

fn supports_embedded_thumbnail(safe_filename: &str) -> bool {
    match known_media_container_ext(safe_filename) {
        // Matches yt-dlp EmbedThumbnailPP supported containers.
        None | Some("mp3" | "mkv" | "mka" | "ogg" | "opus" | "flac" | "m4a" | "mp4" | "m4v" | "mov") => true,
        _ => false,
    }
}

pub fn apply_preferred_audio_format(
    format_selector: &str,
    safe_filename: &str,
    audio_format_id: Option<&str>,
) -> String {
    let Some(audio_id) = audio_format_id.and_then(sanitize_audio_format_id) else {
        return format_selector.to_string();
    };
    let trimmed = format_selector.trim();
    if is_audio_only_filename(safe_filename) {
        return if trimmed.is_empty() {
            format!("{audio_id}/bestaudio")
        } else {
            format!("{audio_id}/{trimmed}")
        };
    }
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("best") {
        return format!("bestvideo+{audio_id}/best");
    }
    let primary = trimmed.split('/').next().unwrap_or(trimmed).trim();
    let unwrapped = primary
        .strip_prefix('(')
        .and_then(|s| s.strip_suffix(')'))
        .map(str::trim)
        .unwrap_or(primary);
    if unwrapped.is_empty() || !unwrapped.contains('+') {
        return format_selector.to_string();
    }
    let video_part = unwrapped.split('+').next().unwrap_or(unwrapped).trim();
    if video_part.is_empty() {
        return format_selector.to_string();
    }
    format!("{video_part}+{audio_id}/{trimmed}")
}

pub fn build_media_post_process_args(
    options: &MediaPostProcessOptions,
    safe_filename: &str,
) -> Vec<String> {
    let normalized = normalize_media_post_process_options(options);
    let ext = known_media_container_ext(safe_filename);
    let mut args = Vec::new();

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
            MediaSubtitleMode::Sidecar => {
                args.push("--write-subs".to_string());
                if normalized.include_auto_subtitles {
                    args.push("--write-auto-subs".to_string());
                }
                args.push("--sub-langs".to_string());
                args.push(joined_langs);
                args.push("--convert-subs".to_string());
                args.push("srt".to_string());
            }
            _ => {}
        }
    }

    if normalized.embed_metadata {
        args.push("--embed-metadata".to_string());
        // Never emit --no-embed-chapters when SponsorBlock Mark is active,
        // because yt-dlp's explicit --no-embed-chapters disables SponsorBlock
        // chapter embedding as well.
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
