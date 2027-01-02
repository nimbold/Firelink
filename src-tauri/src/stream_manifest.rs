use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::net::IpAddr;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use ts_rs::TS;
use url::{Host, Url};

const MAX_MANIFEST_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_PERIOD_PROBE_BYTES: usize = 4 * 1024 * 1024;
const MAX_AD_KEYWORDS: usize = 16;
const MAX_AD_KEYWORD_CHARS: usize = 128;
const MAX_ALLOWED_CHILD_URLS: usize = 512;

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/bindings/")]
pub struct MediaDashPeriod {
    pub id: String,
    pub index: u32,
    #[ts(type = "number | null")]
    pub duration_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub start_label: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ManifestRewriteOptions {
    pub append_url_params: bool,
    pub root_query_pairs: Vec<(String, String)>,
    pub ad_keywords: Vec<String>,
    pub selected_dash_periods: Vec<String>,
    pub hls_custom_key_bytes: Option<Vec<u8>>,
    pub hls_custom_iv_hex: Option<String>,
}

impl ManifestRewriteOptions {
    pub fn is_active(&self) -> bool {
        self.append_url_params
            || !self.ad_keywords.is_empty()
            || !self.selected_dash_periods.is_empty()
            || self.hls_custom_key_bytes.is_some()
    }
}

pub struct ManifestProxyConfig {
    pub manifest_url: String,
    pub headers: Option<String>,
    pub cookies: Option<String>,
    pub user_agent: Option<String>,
    pub proxy: Option<String>,
    pub proxy_bypass: String,
    pub options: ManifestRewriteOptions,
}

struct ManifestProxyState {
    token: String,
    root_url: Url,
    allow_private_upstreams: bool,
    client: reqwest::Client,
    request_headers: HeaderMap,
    options: ManifestRewriteOptions,
    compiled_ad_regexes: Vec<Regex>,
    proxy_origin: String,
    allowed_child_urls: RwLock<HashSet<String>>,
}

pub struct ManifestProxyHandle {
    manifest_url: String,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl ManifestProxyHandle {
    pub fn manifest_url(&self) -> &str {
        &self.manifest_url
    }

    #[cfg(test)]
    pub fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

impl Drop for ManifestProxyHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

#[derive(Deserialize)]
struct ChildQuery {
    u: String,
}

fn constant_time_token_eq(left: &str, right: &str) -> bool {
    let a = left.as_bytes();
    let b = right.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_private_or_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                // Carrier-grade NAT 100.64.0.0/10
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 0b0100_0000)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_private_or_loopback_ip(IpAddr::V4(v4));
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
        }
    }
}

pub fn is_private_or_loopback_url(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(v4)) => is_private_or_loopback_ip(IpAddr::V4(v4)),
        Some(Host::Ipv6(v6)) => is_private_or_loopback_ip(IpAddr::V6(v6)),
        Some(Host::Domain(domain)) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            lower == "localhost"
                || lower.ends_with(".localhost")
                || lower.ends_with(".local")
                || lower.ends_with(".internal")
        }
        None => true,
    }
}

pub fn url_looks_like_direct_manifest(raw_url: &str) -> Option<&'static str> {
    let parsed = Url::parse(raw_url.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let path = parsed.path().to_ascii_lowercase();
    if path.ends_with(".m3u8") {
        Some("m3u8")
    } else if path.ends_with(".mpd") {
        Some("mpd")
    } else if path.ends_with(".ism") || path.contains(".ism/manifest") {
        Some("ism")
    } else {
        None
    }
}

pub fn is_valid_manifest_upstream_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some_and(|h| !h.is_empty())
        && url.username().is_empty()
        && url.password().is_none()
}

fn is_allowed_upstream_target(
    target: &Url,
    allow_private_upstreams: bool,
    proxy_origin: Option<&str>,
) -> bool {
    if !is_valid_manifest_upstream_url(target) {
        return false;
    }
    if let Some(origin) = proxy_origin {
        if target.origin().ascii_serialization() == origin {
            return false;
        }
    }
    if !allow_private_upstreams && is_private_or_loopback_url(target) {
        return false;
    }
    true
}

pub fn compile_ad_keyword_regexes(keywords: &[String]) -> Vec<Regex> {
    let mut compiled = Vec::new();
    for raw in keywords.iter().take(MAX_AD_KEYWORDS) {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.chars().count() > MAX_AD_KEYWORD_CHARS {
            continue;
        }
        if let Ok(re) = RegexBuilder::new(trimmed)
            .case_insensitive(true)
            .size_limit(64 * 1024)
            .dfa_size_limit(64 * 1024)
            .build()
        {
            compiled.push(re);
        } else if let Ok(re) = RegexBuilder::new(&regex::escape(trimmed))
            .case_insensitive(true)
            .size_limit(64 * 1024)
            .build()
        {
            compiled.push(re);
        }
    }
    compiled
}

pub fn append_missing_query_params(target: &Url, root_query_pairs: &[(String, String)]) -> Url {
    if root_query_pairs.is_empty() {
        return target.clone();
    }
    let existing_keys: HashSet<String> = target.query_pairs().map(|(k, _)| k.into_owned()).collect();
    let mut merged = target.clone();
    {
        let mut pairs = merged.query_pairs_mut();
        for (key, value) in root_query_pairs {
            if !existing_keys.contains(key) {
                pairs.append_pair(key, value);
            }
        }
    }
    merged
}

fn resolve_manifest_uri(
    raw_uri: &str,
    base_url: &Url,
    append_params: bool,
    root_query_pairs: &[(String, String)],
) -> Option<Url> {
    let trimmed = raw_uri.trim();
    if trimmed.is_empty() {
        return None;
    }
    let resolved = base_url.join(trimmed).ok()?;
    if !is_valid_manifest_upstream_url(&resolved) {
        return None;
    }
    Some(if append_params {
        append_missing_query_params(&resolved, root_query_pairs)
    } else {
        resolved
    })
}

fn proxy_child_url(proxy_origin: &str, token: &str, target: &Url) -> String {
    let encoded: String =
        url::form_urlencoded::byte_serialize(target.as_str().as_bytes()).collect();
    format!("{proxy_origin}/{token}/child?u={encoded}")
}

fn rewrite_hls_uri_attribute<F>(line: &str, mut transform: F) -> String
where
    F: FnMut(&str) -> Option<String>,
{
    let Some(uri_idx) = line.find("URI=\"") else {
        return line.to_string();
    };
    let value_start = uri_idx + 5;
    let Some(rel_end) = line[value_start..].find('"') else {
        return line.to_string();
    };
    let value_end = value_start + rel_end;
    let original_uri = &line[value_start..value_end];
    let Some(replacement) = transform(original_uri) else {
        return line.to_string();
    };
    let mut out = String::with_capacity(line.len() + replacement.len());
    out.push_str(&line[..value_start]);
    out.push_str(&replacement);
    out.push_str(&line[value_end..]);
    out
}

fn matches_any_ad_regex(url: &str, regexes: &[Regex]) -> bool {
    regexes.iter().any(|re| re.is_match(url))
}

fn format_custom_hls_key_tag(proxy_origin: &str, token: &str, iv_hex: Option<&str>) -> String {
    let key_uri = format!("{proxy_origin}/{token}/hls-key");
    if let Some(iv) = iv_hex.map(str::trim).filter(|v| !v.is_empty()) {
        format!("#EXT-X-KEY:METHOD=AES-128,URI=\"{key_uri}\",IV=0x{iv}")
    } else {
        format!("#EXT-X-KEY:METHOD=AES-128,URI=\"{key_uri}\"")
    }
}

#[cfg(test)]
pub fn rewrite_hls_playlist(
    body: &str,
    base_url: &Url,
    options: &ManifestRewriteOptions,
    ad_regexes: &[Regex],
    proxy_origin: &str,
    token: &str,
) -> String {
    rewrite_hls_playlist_with_children(
        body,
        base_url,
        options,
        ad_regexes,
        proxy_origin,
        token,
        None,
    )
}

fn rewrite_hls_playlist_with_children(
    body: &str,
    base_url: &Url,
    options: &ManifestRewriteOptions,
    ad_regexes: &[Regex],
    proxy_origin: &str,
    token: &str,
    mut discovered_children: Option<&mut Vec<String>>,
) -> String {
    let lines: Vec<&str> = body.lines().collect();
    let is_master = lines.iter().any(|line| {
        let trimmed = line.trim();
        trimmed.starts_with("#EXT-X-STREAM-INF:") || trimmed.starts_with("#EXT-X-I-FRAME-STREAM-INF:")
    });

    if is_master {
        let mut out = Vec::with_capacity(lines.len());
        let mut expect_variant_uri = false;
        for raw_line in lines {
            let trimmed = raw_line.trim();
            if expect_variant_uri {
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    out.push(raw_line.to_string());
                    continue;
                }
                expect_variant_uri = false;
                if let Some(resolved) = resolve_manifest_uri(
                    trimmed,
                    base_url,
                    options.append_url_params,
                    &options.root_query_pairs,
                ) {
                    if let Some(children) = discovered_children.as_deref_mut() {
                        children.push(resolved.to_string());
                    }
                    out.push(proxy_child_url(proxy_origin, token, &resolved));
                } else {
                    out.push(raw_line.to_string());
                }
                continue;
            }
            if trimmed.starts_with("#EXT-X-STREAM-INF:") {
                expect_variant_uri = true;
                out.push(raw_line.to_string());
            } else if trimmed.starts_with("#EXT-X-MEDIA:")
                || trimmed.starts_with("#EXT-X-I-FRAME-STREAM-INF:")
            {
                let rewritten = rewrite_hls_uri_attribute(raw_line, |uri| {
                    let resolved = resolve_manifest_uri(
                        uri,
                        base_url,
                        options.append_url_params,
                        &options.root_query_pairs,
                    )?;
                    if let Some(children) = discovered_children.as_deref_mut() {
                        children.push(resolved.to_string());
                    }
                    Some(proxy_child_url(proxy_origin, token, &resolved))
                });
                out.push(rewritten);
            } else {
                out.push(raw_line.to_string());
            }
        }
        return out.join("\n");
    }

    // Media playlist rewriting: resolve segment/map/key URIs, apply custom HLS
    // AES-128 key/IV if configured, and filter ad segments cleanly.
    // Sticky playlist-state tags (#EXT-X-KEY, #EXT-X-MAP) are emitted directly
    // to `out` (never placed in `pending_segment_tags`), so filtering out an ad
    // segment can never drop decryption keys or fMP4 init maps needed by later
    // segments.
    let mut out: Vec<String> = Vec::with_capacity(lines.len() + 2);
    let mut pending_segment_tags: Vec<String> = Vec::new();
    let has_custom_key = options.hls_custom_key_bytes.is_some();
    let mut custom_key_emitted = false;
    let mut dropped_since_last_kept = false;

    for raw_line in lines {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with("#EXT-X-KEY:") {
            if !pending_segment_tags.is_empty() {
                out.append(&mut pending_segment_tags);
            }
            if has_custom_key {
                if !custom_key_emitted {
                    out.push(format_custom_hls_key_tag(
                        proxy_origin,
                        token,
                        options.hls_custom_iv_hex.as_deref(),
                    ));
                    custom_key_emitted = true;
                }
            } else {
                let rewritten = rewrite_hls_uri_attribute(raw_line, |uri| {
                    let resolved = resolve_manifest_uri(
                        uri,
                        base_url,
                        options.append_url_params,
                        &options.root_query_pairs,
                    )?;
                    Some(resolved.to_string())
                });
                out.push(rewritten);
            }
            continue;
        }
        if trimmed.starts_with("#EXT-X-MAP:") {
            if !pending_segment_tags.is_empty() {
                out.append(&mut pending_segment_tags);
            }
            let rewritten = rewrite_hls_uri_attribute(raw_line, |uri| {
                let resolved = resolve_manifest_uri(
                    uri,
                    base_url,
                    options.append_url_params,
                    &options.root_query_pairs,
                )?;
                Some(resolved.to_string())
            });
            out.push(rewritten);
            continue;
        }
        if trimmed.starts_with("#EXTINF:")
            || trimmed.starts_with("#EXT-X-BYTERANGE:")
            || trimmed.starts_with("#EXT-X-PROGRAM-DATE-TIME:")
        {
            pending_segment_tags.push(raw_line.to_string());
            continue;
        }
        if trimmed.starts_with("#EXT-X-DISCONTINUITY") {
            if !pending_segment_tags.is_empty() {
                out.append(&mut pending_segment_tags);
            }
            if !dropped_since_last_kept {
                out.push(raw_line.to_string());
            }
            continue;
        }
        if trimmed.starts_with('#') {
            if !pending_segment_tags.is_empty() {
                out.append(&mut pending_segment_tags);
            }
            out.push(raw_line.to_string());
            continue;
        }

        // Segment URI line.
        let resolved_str = resolve_manifest_uri(
            trimmed,
            base_url,
            options.append_url_params,
            &options.root_query_pairs,
        )
        .map(|u| u.to_string())
        .unwrap_or_else(|| trimmed.to_string());

        if !ad_regexes.is_empty() && matches_any_ad_regex(&resolved_str, ad_regexes) {
            pending_segment_tags.clear();
            dropped_since_last_kept = true;
            continue;
        }

        if has_custom_key && !custom_key_emitted {
            out.push(format_custom_hls_key_tag(
                proxy_origin,
                token,
                options.hls_custom_iv_hex.as_deref(),
            ));
            custom_key_emitted = true;
        }
        if dropped_since_last_kept {
            if !out.last().is_some_and(|l| l.trim() == "#EXT-X-DISCONTINUITY") {
                out.push("#EXT-X-DISCONTINUITY".to_string());
            }
            dropped_since_last_kept = false;
        }
        out.append(&mut pending_segment_tags);
        out.push(resolved_str);
    }

    if !pending_segment_tags.is_empty() {
        out.append(&mut pending_segment_tags);
    }
    out.join("\n")
}

pub fn parse_iso8601_duration_seconds(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    let rest = trimmed.strip_prefix("PT").or_else(|| trimmed.strip_prefix("pt"))?;
    let mut total = 0.0_f64;
    let mut number_buf = String::new();
    let mut any_unit = false;
    for ch in rest.chars() {
        if ch.is_ascii_digit() || ch == '.' {
            number_buf.push(ch);
            continue;
        }
        let val: f64 = number_buf.parse().ok()?;
        number_buf.clear();
        match ch.to_ascii_uppercase() {
            'H' => total += val * 3600.0,
            'M' => total += val * 60.0,
            'S' => total += val,
            _ => return None,
        }
        any_unit = true;
    }
    (any_unit && total.is_finite() && total >= 0.0).then_some(total)
}

fn extract_xml_attr(open_tag: &str, attr_name: &str) -> Option<String> {
    let pattern = format!(r#"\b{}\s*=\s*"([^"]*)""#, regex::escape(attr_name));
    let re = Regex::new(&pattern).ok()?;
    re.captures(open_tag)
        .and_then(|caps| caps.get(1))
        .map(|m| m.as_str().trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn parse_dash_periods(xml: &str) -> Vec<MediaDashPeriod> {
    static PERIOD_RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = PERIOD_RE.get_or_init(|| {
        Regex::new(r"(?s)<Period\b([^>]*)>(.*?)</Period>").expect("valid Period regex")
    });
    let mut periods = Vec::new();
    for (idx, caps) in re.captures_iter(xml).enumerate() {
        let attrs = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let id = extract_xml_attr(attrs, "id").unwrap_or_else(|| idx.to_string());
        let duration_seconds =
            extract_xml_attr(attrs, "duration").and_then(|v| parse_iso8601_duration_seconds(&v));
        let start_label = extract_xml_attr(attrs, "start");
        periods.push(MediaDashPeriod {
            id,
            index: idx as u32,
            duration_seconds,
            start_label,
        });
    }
    if periods.len() < 2 {
        return Vec::new();
    }
    periods
}

fn xml_unescape_url(raw: &str) -> String {
    raw.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn xml_escape_attr(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn base_directory_url(url: &Url) -> String {
    let mut cloned = url.clone();
    cloned.set_fragment(None);
    cloned.set_query(None);
    let path = cloned.path().to_string();
    let dir_path = match path.rfind('/') {
        Some(idx) => &path[..=idx],
        None => "/",
    };
    cloned.set_path(dir_path);
    cloned.to_string()
}

fn append_params_to_dash_attr(raw_val: &str, root_query_pairs: &[(String, String)]) -> String {
    if root_query_pairs.is_empty() {
        return raw_val.to_string();
    }
    let unescaped = xml_unescape_url(raw_val);
    let (base, existing_query) = match unescaped.split_once('?') {
        Some((b, q)) => (b, q),
        None => (unescaped.as_str(), ""),
    };
    let mut existing_keys = HashSet::new();
    if !existing_query.is_empty() {
        for part in existing_query.split('&') {
            if let Some((k, _)) = part.split_once('=') {
                existing_keys.insert(k.to_string());
            } else if !part.is_empty() {
                existing_keys.insert(part.to_string());
            }
        }
    }
    let mut extra = Vec::new();
    for (k, v) in root_query_pairs {
        if !existing_keys.contains(k) {
            let ek: String = url::form_urlencoded::byte_serialize(k.as_bytes()).collect();
            let ev: String = url::form_urlencoded::byte_serialize(v.as_bytes()).collect();
            extra.push(format!("{ek}={ev}"));
        }
    }
    if extra.is_empty() {
        return raw_val.to_string();
    }
    let merged = if existing_query.is_empty() {
        format!("{base}?{}", extra.join("&"))
    } else {
        format!("{base}?{existing_query}&{}", extra.join("&"))
    };
    xml_escape_attr(&merged)
}

fn dash_period_matches_ad_regexes(id: &str, period_xml: &str, ad_regexes: &[Regex]) -> bool {
    if ad_regexes.is_empty() {
        return false;
    }
    if matches_any_ad_regex(id, ad_regexes) {
        return true;
    }
    static PERIOD_URI_RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let uri_re = PERIOD_URI_RE.get_or_init(|| {
        Regex::new(r#"(?s)(?:<BaseURL\b[^>]*>(.*?)</BaseURL>|\b(?:media|initialization|sourceURL)\s*=\s*"([^"]+)")"#)
            .expect("valid DASH period URI regex")
    });
    for caps in uri_re.captures_iter(period_xml) {
        if let Some(val) = caps.get(1).or_else(|| caps.get(2)) {
            let candidate = xml_unescape_url(val.as_str().trim());
            if matches_any_ad_regex(&candidate, ad_regexes) {
                return true;
            }
        }
    }
    false
}

pub fn rewrite_dash_mpd(
    body: &str,
    base_url: &Url,
    options: &ManifestRewriteOptions,
    ad_regexes: &[Regex],
) -> String {
    static PERIOD_RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static BASE_URL_RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static MPD_OPEN_RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static TEMPLATE_ATTR_RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();

    let period_re = PERIOD_RE.get_or_init(|| {
        Regex::new(r"(?s)<Period\b([^>]*)>(.*?)</Period>").expect("valid Period regex")
    });
    let base_url_re = BASE_URL_RE.get_or_init(|| {
        Regex::new(r"(?s)<BaseURL\b([^>]*)>(.*?)</BaseURL>").expect("valid BaseURL regex")
    });
    let mpd_open_re =
        MPD_OPEN_RE.get_or_init(|| Regex::new(r"(?s)<MPD\b[^>]*>").expect("valid MPD regex"));
    let template_attr_re = TEMPLATE_ATTR_RE.get_or_init(|| {
        Regex::new(r#"\b(media|initialization)\s*=\s*"([^"]+)""#)
            .expect("valid DASH attribute regex")
    });

    let selected: HashSet<&str> = options
        .selected_dash_periods
        .iter()
        .map(String::as_str)
        .collect();

    // 1. Filter <Period> blocks by explicit selection and/or ad keywords.
    // Fail-safe: if filtering would drop every <Period>, preserve the original
    // periods instead of emitting an invalid empty MPD.
    let filtered = if !selected.is_empty() || !ad_regexes.is_empty() {
        let mut period_index = 0usize;
        let mut kept_count = 0usize;
        let mut total_count = 0usize;
        let candidate = period_re
            .replace_all(body, |caps: &regex::Captures<'_>| {
                let current_idx = period_index;
                period_index += 1;
                total_count += 1;
                let full = caps.get(0).map(|m| m.as_str()).unwrap_or("");
                let attrs = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                let id = extract_xml_attr(attrs, "id").unwrap_or_else(|| current_idx.to_string());
                let idx_str = current_idx.to_string();
                if !selected.is_empty()
                    && !selected.contains(id.as_str())
                    && !selected.contains(idx_str.as_str())
                {
                    return String::new();
                }
                if dash_period_matches_ad_regexes(&id, full, ad_regexes) {
                    return String::new();
                }
                kept_count += 1;
                full.to_string()
            })
            .into_owned();
        if total_count > 0 && kept_count == 0 {
            body.to_string()
        } else {
            candidate
        }
    } else {
        body.to_string()
    };

    // 2. Ensure <BaseURL> resolves relative paths against the original remote host
    // instead of the loopback proxy host.
    let mut with_base = if base_url_re.is_match(&filtered) {
        base_url_re
            .replace_all(&filtered, |caps: &regex::Captures<'_>| {
                let attrs = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                let inner = xml_unescape_url(caps.get(2).map(|m| m.as_str()).unwrap_or("").trim());
                let resolved = base_url
                    .join(&inner)
                    .map(|u| u.to_string())
                    .unwrap_or(inner);
                format!("<BaseURL{attrs}>{}</BaseURL>", xml_escape_attr(&resolved))
            })
            .into_owned()
    } else if let Some(m) = mpd_open_re.find(&filtered) {
        let dir = xml_escape_attr(&base_directory_url(base_url));
        let mut out = String::with_capacity(filtered.len() + dir.len() + 24);
        out.push_str(&filtered[..m.end()]);
        out.push_str("\n  <BaseURL>");
        out.push_str(&dir);
        out.push_str("</BaseURL>");
        out.push_str(&filtered[m.end()..]);
        out
    } else {
        filtered
    };

    // 3. Propagate query params onto media/initialization templates when requested.
    if options.append_url_params && !options.root_query_pairs.is_empty() {
        with_base = template_attr_re
            .replace_all(&with_base, |caps: &regex::Captures<'_>| {
                let attr_name = caps.get(1).map(|m| m.as_str()).unwrap_or("media");
                let raw_val = caps.get(2).map(|m| m.as_str()).unwrap_or("");
                let updated = append_params_to_dash_attr(raw_val, &options.root_query_pairs);
                format!(r#"{attr_name}="{updated}""#)
            })
            .into_owned();
    }

    with_base
}

fn build_upstream_http_client(
    proxy: Option<&str>,
    proxy_bypass: &str,
    user_agent: Option<&str>,
    timeout: Duration,
    allow_private_upstreams: bool,
    proxy_origin: Option<String>,
) -> Result<reqwest::Client, String> {
    crate::ensure_reqwest_crypto_provider();
    let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("too many redirects");
        }
        if !is_allowed_upstream_target(
            attempt.url(),
            allow_private_upstreams,
            proxy_origin.as_deref(),
        ) {
            return attempt.error("blocked redirect to disallowed upstream");
        }
        attempt.follow()
    });
    let mut builder = reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(15))
        .redirect(redirect_policy);
    if let Some(ua) = user_agent.map(str::trim).filter(|s| !s.is_empty()) {
        builder = builder.user_agent(ua);
    }
    let route = crate::network::NetworkRoute::from_proxy(proxy);
    let builder = route.configure_reqwest_with_bypass(builder, proxy_bypass)?;
    builder
        .build()
        .map_err(|e| format!("Failed to initialize manifest HTTP client: {e}"))
}

fn build_upstream_headers(headers: Option<&str>, cookies: Option<&str>) -> HeaderMap {
    let mut map = HeaderMap::new();
    let mut has_cookie = false;
    if let Some(raw_headers) = headers {
        for line in raw_headers.lines() {
            let Some((raw_name, raw_value)) = line.split_once(':') else {
                continue;
            };
            let Ok(name) = HeaderName::from_bytes(raw_name.trim().as_bytes()) else {
                continue;
            };
            let Ok(value) = HeaderValue::from_str(raw_value.trim()) else {
                continue;
            };
            if name == header::COOKIE {
                has_cookie = true;
            }
            map.insert(name, value);
        }
    }
    if !has_cookie {
        if let Some(raw_cookies) = cookies.map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(value) = HeaderValue::from_str(raw_cookies) {
                map.insert(header::COOKIE, value);
            }
        }
    }
    map
}

fn headers_for_upstream_target(
    base_headers: &HeaderMap,
    root_url: &Url,
    target_url: &Url,
) -> HeaderMap {
    if target_url.origin() == root_url.origin() {
        return base_headers.clone();
    }
    // Strip credential headers when a child manifest lives on a different origin.
    let mut scoped = HeaderMap::with_capacity(base_headers.len());
    for (name, value) in base_headers {
        if name == header::COOKIE
            || name == header::AUTHORIZATION
            || name == header::PROXY_AUTHORIZATION
        {
            continue;
        }
        scoped.insert(name.clone(), value.clone());
    }
    scoped
}

async fn fetch_bounded_manifest_text(
    client: &reqwest::Client,
    url: &Url,
    headers: &HeaderMap,
    max_bytes: usize,
    allow_private_upstreams: bool,
    proxy_origin: Option<&str>,
) -> Result<(Url, String, String), StatusCode> {
    if !is_allowed_upstream_target(url, allow_private_upstreams, proxy_origin) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut response = client
        .get(url.clone())
        .headers(headers.clone())
        .send()
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if !response.status().is_success() {
        return Err(StatusCode::from_u16(response.status().as_u16())
            .unwrap_or(StatusCode::BAD_GATEWAY));
    }
    let final_url = response.url().clone();
    if !is_allowed_upstream_target(&final_url, allow_private_upstreams, proxy_origin) {
        return Err(StatusCode::BAD_GATEWAY);
    }
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if response
        .content_length()
        .is_some_and(|len| len as usize > max_bytes)
    {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let mut buf = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| StatusCode::BAD_GATEWAY)? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        buf.extend_from_slice(&chunk);
    }
    let text = String::from_utf8_lossy(&buf).into_owned();
    Ok((final_url, content_type, text))
}

fn looks_like_hls(content_type: &str, url: &Url, body: &str) -> bool {
    let ct = content_type.to_ascii_lowercase();
    ct.contains("mpegurl")
        || url.path().to_ascii_lowercase().ends_with(".m3u8")
        || body.trim_start().starts_with("#EXTM3U")
}

fn looks_like_dash(content_type: &str, url: &Url, body: &str) -> bool {
    let ct = content_type.to_ascii_lowercase();
    ct.contains("dash+xml")
        || url.path().to_ascii_lowercase().ends_with(".mpd")
        || body.contains("<MPD")
}

async fn serve_rewritten_manifest(
    state: Arc<ManifestProxyState>,
    target_url: Url,
) -> impl IntoResponse {
    let scoped_headers = headers_for_upstream_target(
        &state.request_headers,
        &state.root_url,
        &target_url,
    );
    let (final_url, content_type, text) = match fetch_bounded_manifest_text(
        &state.client,
        &target_url,
        &scoped_headers,
        MAX_MANIFEST_BODY_BYTES,
        state.allow_private_upstreams,
        Some(state.proxy_origin.as_str()),
    )
    .await
    {
        Ok(res) => res,
        Err(status) => return (status, [(header::CONTENT_TYPE, "text/plain")], String::new()),
    };

    if looks_like_hls(&content_type, &final_url, &text) {
        let mut discovered_children = Vec::new();
        let rewritten = rewrite_hls_playlist_with_children(
            &text,
            &final_url,
            &state.options,
            &state.compiled_ad_regexes,
            &state.proxy_origin,
            &state.token,
            Some(&mut discovered_children),
        );
        if !discovered_children.is_empty() {
            let mut allowed = state
                .allowed_child_urls
                .write()
                .unwrap_or_else(|e| e.into_inner());
            for child in discovered_children {
                if allowed.len() >= MAX_ALLOWED_CHILD_URLS {
                    break;
                }
                if let Ok(parsed) = Url::parse(&child) {
                    if is_allowed_upstream_target(
                        &parsed,
                        state.allow_private_upstreams,
                        Some(state.proxy_origin.as_str()),
                    ) {
                        allowed.insert(child);
                    }
                }
            }
        }
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")],
            rewritten,
        );
    }
    if looks_like_dash(&content_type, &final_url, &text) {
        let rewritten = rewrite_dash_mpd(
            &text,
            &final_url,
            &state.options,
            &state.compiled_ad_regexes,
        );
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/dash+xml")],
            rewritten,
        );
    }
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
        text,
    )
}

async fn root_manifest_handler(
    Path((token, manifest_file)): Path<(String, String)>,
    State(state): State<Arc<ManifestProxyState>>,
) -> impl IntoResponse {
    if !constant_time_token_eq(&token, &state.token)
        || (manifest_file != "manifest.m3u8" && manifest_file != "manifest.mpd")
    {
        return (
            StatusCode::FORBIDDEN,
            [(header::CONTENT_TYPE, "text/plain")],
            String::new(),
        )
            .into_response();
    }
    serve_rewritten_manifest(Arc::clone(&state), state.root_url.clone())
        .await
        .into_response()
}

async fn child_manifest_handler(
    Path(token): Path<String>,
    Query(query): Query<ChildQuery>,
    State(state): State<Arc<ManifestProxyState>>,
) -> impl IntoResponse {
    if !constant_time_token_eq(&token, &state.token) {
        return (
            StatusCode::FORBIDDEN,
            [(header::CONTENT_TYPE, "text/plain")],
            String::new(),
        )
            .into_response();
    }
    let Ok(target_url) = Url::parse(query.u.trim()) else {
        return (
            StatusCode::BAD_REQUEST,
            [(header::CONTENT_TYPE, "text/plain")],
            String::new(),
        )
            .into_response();
    };
    if !is_allowed_upstream_target(
        &target_url,
        state.allow_private_upstreams,
        Some(state.proxy_origin.as_str()),
    ) {
        return (
            StatusCode::FORBIDDEN,
            [(header::CONTENT_TYPE, "text/plain")],
            String::new(),
        )
            .into_response();
    }
    let is_registered_child = {
        let allowed = state
            .allowed_child_urls
            .read()
            .unwrap_or_else(|e| e.into_inner());
        allowed.contains(target_url.as_str())
    };
    if !is_registered_child {
        return (
            StatusCode::FORBIDDEN,
            [(header::CONTENT_TYPE, "text/plain")],
            String::new(),
        )
            .into_response();
    }
    serve_rewritten_manifest(state, target_url)
        .await
        .into_response()
}

async fn hls_key_handler(
    Path(token): Path<String>,
    State(state): State<Arc<ManifestProxyState>>,
) -> impl IntoResponse {
    if !constant_time_token_eq(&token, &state.token) {
        return (StatusCode::FORBIDDEN, Vec::new()).into_response();
    }
    let Some(key_bytes) = state.options.hls_custom_key_bytes.as_ref() else {
        return (StatusCode::NOT_FOUND, Vec::new()).into_response();
    };
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/octet-stream")],
        key_bytes.clone(),
    )
        .into_response()
}

impl ManifestProxyHandle {
    /// Start the ephemeral manifest preprocessor proxy if `config.manifest_url`
    /// points to a direct HLS or DASH manifest (including extensionless CDN
    /// manifest URLs identified by `Content-Type` / body signature). Returns
    /// `Ok(None)` for ordinary webpage URLs (e.g. YouTube/Twitch/Vimeo) so
    /// `yt-dlp`'s native webpage extractors remain completely unaffected.
    pub async fn start_if_manifest(config: ManifestProxyConfig) -> Result<Option<Self>, String> {
        let root_url = Url::parse(config.manifest_url.trim())
            .map_err(|e| format!("Invalid manifest URL: {e}"))?;
        if !is_valid_manifest_upstream_url(&root_url) {
            return Err(
                "Manifest proxy only supports http(s) URLs without embedded credentials"
                    .to_string(),
            );
        }
        let allow_private_upstreams = is_private_or_loopback_url(&root_url);
        let request_headers =
            build_upstream_headers(config.headers.as_deref(), config.cookies.as_deref());

        let detected_ext = match url_looks_like_direct_manifest(root_url.as_str()) {
            Some("mpd") => Some("mpd"),
            Some("m3u8") => Some("m3u8"),
            Some("ism") => return Ok(None),
            _ => {
                // Skip probing known webpage extractor hosts immediately.
                if crate::is_youtube_url(root_url.as_str()) {
                    return Ok(None);
                }
                let probe_client = build_upstream_http_client(
                    config.proxy.as_deref(),
                    &config.proxy_bypass,
                    config.user_agent.as_deref(),
                    Duration::from_secs(8),
                    allow_private_upstreams,
                    None,
                )?;
                match fetch_bounded_manifest_text(
                    &probe_client,
                    &root_url,
                    &request_headers,
                    MAX_PERIOD_PROBE_BYTES,
                    allow_private_upstreams,
                    None,
                )
                .await
                {
                    Ok((final_url, content_type, body)) => {
                        if looks_like_hls(&content_type, &final_url, &body) {
                            Some("m3u8")
                        } else if looks_like_dash(&content_type, &final_url, &body) {
                            Some("mpd")
                        } else {
                            None
                        }
                    }
                    Err(_) => None,
                }
            }
        };

        let Some(ext) = detected_ext else {
            return Ok(None);
        };

        let mut options = config.options;
        if options.append_url_params && options.root_query_pairs.is_empty() {
            options.root_query_pairs = root_url
                .query_pairs()
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
        }
        let compiled_ad_regexes = compile_ad_keyword_regexes(&options.ad_keywords);
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed to bind local manifest proxy: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed to inspect local manifest proxy address: {e}"))?
            .port();
        let proxy_origin = format!("http://127.0.0.1:{port}");
        let client = build_upstream_http_client(
            config.proxy.as_deref(),
            &config.proxy_bypass,
            config.user_agent.as_deref(),
            Duration::from_secs(20),
            allow_private_upstreams,
            Some(proxy_origin.clone()),
        )?;
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let manifest_url = format!("{proxy_origin}/{token}/manifest.{ext}");
        let state = Arc::new(ManifestProxyState {
            token,
            root_url,
            allow_private_upstreams,
            client,
            request_headers,
            options,
            compiled_ad_regexes,
            proxy_origin,
            allowed_child_urls: RwLock::new(HashSet::new()),
        });

        let app = Router::new()
            .route("/{token}/child", get(child_manifest_handler))
            .route("/{token}/hls-key", get(hls_key_handler))
            .route("/{token}/{manifest_file}", get(root_manifest_handler))
            .with_state(state);

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    let _ = shutdown_rx.await;
                })
                .await;
        });

        Ok(Some(Self {
            manifest_url,
            shutdown_tx: Some(shutdown_tx),
        }))
    }
}

pub async fn probe_dash_periods_if_mpd(
    raw_url: &str,
    headers: Option<&str>,
    cookies: Option<&str>,
    user_agent: Option<&str>,
    proxy: Option<&str>,
    proxy_bypass: &str,
) -> Vec<MediaDashPeriod> {
    if url_looks_like_direct_manifest(raw_url) != Some("mpd") {
        return Vec::new();
    }
    let Ok(url) = Url::parse(raw_url.trim()) else {
        return Vec::new();
    };
    if !is_valid_manifest_upstream_url(&url) {
        return Vec::new();
    }
    let allow_private_upstreams = is_private_or_loopback_url(&url);
    let Ok(client) = build_upstream_http_client(
        proxy,
        proxy_bypass,
        user_agent,
        Duration::from_secs(8),
        allow_private_upstreams,
        None,
    ) else {
        return Vec::new();
    };
    let request_headers = build_upstream_headers(headers, cookies);
    let Ok((_final_url, _ct, body)) = fetch_bounded_manifest_text(
        &client,
        &url,
        &request_headers,
        MAX_PERIOD_PROBE_BYTES,
        allow_private_upstreams,
        None,
    )
    .await
    else {
        return Vec::new();
    };
    parse_dash_periods(&body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn appends_missing_query_params_without_overwriting_existing_keys() {
        let base = Url::parse("https://cdn.example.com/hls/seg001.ts?v=1").unwrap();
        let merged = append_missing_query_params(
            &base,
            &[
                ("v".into(), "999".into()),
                ("token".into(), "abc123".into()),
                ("exp".into(), "1700000000".into()),
            ],
        );
        assert_eq!(
            merged.as_str(),
            "https://cdn.example.com/hls/seg001.ts?v=1&token=abc123&exp=1700000000"
        );
    }

    #[test]
    fn rewrites_hls_media_playlist_with_params_custom_key_and_ad_filter() {
        let playlist = "\
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXT-X-KEY:METHOD=AES-128,URI=\"old.key\"
#EXTINF:6.0,
seg-001.ts
#EXT-X-DISCONTINUITY
#EXTINF:5.0,
https://ads.example.com/preroll-01.ts
#EXT-X-DISCONTINUITY
#EXTINF:6.0,
seg-002.ts
#EXT-X-ENDLIST";
        let base = Url::parse("https://cdn.example.com/live/index.m3u8?token=xyz").unwrap();
        let options = ManifestRewriteOptions {
            append_url_params: true,
            root_query_pairs: vec![("token".into(), "xyz".into())],
            ad_keywords: vec!["preroll".into()],
            selected_dash_periods: Vec::new(),
            hls_custom_key_bytes: Some(vec![0x11; 16]),
            hls_custom_iv_hex: Some("00000000000000000000000000000001".into()),
        };
        let ad_regexes = compile_ad_keyword_regexes(&options.ad_keywords);
        let rewritten = rewrite_hls_playlist(
            playlist,
            &base,
            &options,
            &ad_regexes,
            "http://127.0.0.1:9999",
            "tok123",
        );
        assert!(rewritten.contains(
            "#EXT-X-KEY:METHOD=AES-128,URI=\"http://127.0.0.1:9999/tok123/hls-key\",IV=0x00000000000000000000000000000001"
        ));
        assert!(!rewritten.contains("old.key"));
        assert!(!rewritten.contains("preroll-01.ts"));
        assert!(rewritten.contains("https://cdn.example.com/live/seg-001.ts?token=xyz"));
        assert!(rewritten.contains("https://cdn.example.com/live/seg-002.ts?token=xyz"));
    }

    #[test]
    fn hls_ad_filtering_preserves_sticky_key_and_init_map_tags() {
        let playlist = "\
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MAP:URI=\"init.mp4\"
#EXT-X-KEY:METHOD=AES-128,URI=\"media.key\"
#EXTINF:5.0,
preroll-ad.m4s
#EXTINF:6.0,
main-001.m4s
#EXT-X-ENDLIST";
        let base = Url::parse("https://cdn.example.com/vod/stream.m3u8?sig=1").unwrap();
        let options = ManifestRewriteOptions {
            append_url_params: true,
            root_query_pairs: vec![("sig".into(), "1".into())],
            ad_keywords: vec!["preroll".into()],
            ..Default::default()
        };
        let ad_regexes = compile_ad_keyword_regexes(&options.ad_keywords);
        let rewritten = rewrite_hls_playlist(
            playlist,
            &base,
            &options,
            &ad_regexes,
            "http://127.0.0.1:9999",
            "tok",
        );
        assert!(rewritten.contains(
            "#EXT-X-MAP:URI=\"https://cdn.example.com/vod/init.mp4?sig=1\""
        ));
        assert!(rewritten.contains(
            "#EXT-X-KEY:METHOD=AES-128,URI=\"https://cdn.example.com/vod/media.key?sig=1\""
        ));
        assert!(!rewritten.contains("preroll-ad.m4s"));
        assert!(rewritten.contains("https://cdn.example.com/vod/main-001.m4s?sig=1"));
    }

    #[test]
    fn rewrites_hls_master_playlist_variants_and_audio_renditions_through_child_proxy() {
        let master = "\
#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"English\",URI=\"audio/en.m3u8\"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,AUDIO=\"a\"
video/1080p.m3u8";
        let base = Url::parse("https://cdn.example.com/v/master.m3u8?sig=42").unwrap();
        let options = ManifestRewriteOptions {
            append_url_params: true,
            root_query_pairs: vec![("sig".into(), "42".into())],
            ..Default::default()
        };
        let rewritten = rewrite_hls_playlist(
            master,
            &base,
            &options,
            &[],
            "http://127.0.0.1:8123",
            "secret",
        );
        assert!(rewritten.contains("http://127.0.0.1:8123/secret/child?u=https%3A%2F%2Fcdn.example.com%2Fv%2Faudio%2Fen.m3u8%3Fsig%3D42"));
        assert!(rewritten.contains("http://127.0.0.1:8123/secret/child?u=https%3A%2F%2Fcdn.example.com%2Fv%2Fvideo%2F1080p.m3u8%3Fsig%3D42"));
    }

    #[test]
    fn parses_and_filters_multi_period_dash_mpd_with_base_url_and_params() {
        let mpd = r#"<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT20S">
  <Period id="ad-0" start="PT0S" duration="PT5S">
    <AdaptationSet><SegmentTemplate media="ad-$Number$.m4s" initialization="ad-init.m4s"/></AdaptationSet>
  </Period>
  <Period id="main-1" start="PT5S" duration="PT15S">
    <AdaptationSet><SegmentTemplate media="main-$Number$.m4s" initialization="main-init.m4s"/></AdaptationSet>
  </Period>
</MPD>"#;
        let periods = parse_dash_periods(mpd);
        assert_eq!(periods.len(), 2);
        assert_eq!(periods[0].id, "ad-0");
        assert_eq!(periods[0].duration_seconds, Some(5.0));
        assert_eq!(periods[1].id, "main-1");
        assert_eq!(periods[1].duration_seconds, Some(15.0));

        let base = Url::parse("https://cdn.example.com/dash/stream.mpd?token=t1").unwrap();
        let options = ManifestRewriteOptions {
            append_url_params: true,
            root_query_pairs: vec![("token".into(), "t1".into())],
            selected_dash_periods: vec!["main-1".into()],
            ..Default::default()
        };
        let rewritten = rewrite_dash_mpd(mpd, &base, &options, &[]);
        assert!(!rewritten.contains("ad-0"));
        assert!(rewritten.contains("main-1"));
        assert!(rewritten.contains("<BaseURL>https://cdn.example.com/dash/</BaseURL>"));
        assert!(rewritten.contains(r#"media="main-$Number$.m4s?token=t1""#));
        assert!(rewritten.contains(r#"initialization="main-init.m4s?token=t1""#));

        // Fail-safe: if an ad filter would drop every <Period>, keep original periods.
        let overbroad = compile_ad_keyword_regexes(&["m4s".into()]);
        let safe_fallback = rewrite_dash_mpd(mpd, &base, &ManifestRewriteOptions::default(), &overbroad);
        assert!(safe_fallback.contains("ad-0"));
        assert!(safe_fallback.contains("main-1"));
    }

    #[test]
    fn parses_iso8601_duration_variants() {
        assert_eq!(parse_iso8601_duration_seconds("PT1H2M3.5S"), Some(3723.5));
        assert_eq!(parse_iso8601_duration_seconds("PT45S"), Some(45.0));
        assert_eq!(parse_iso8601_duration_seconds("invalid"), None);
    }

    #[test]
    fn blocks_ssrf_targets_and_scopes_credentials_to_root_origin() {
        let remote_root = Url::parse("https://cdn.example.com/master.m3u8").unwrap();
        assert!(!is_private_or_loopback_url(&remote_root));
        assert!(is_private_or_loopback_url(&Url::parse("http://127.0.0.1:6412/status").unwrap()));
        assert!(is_private_or_loopback_url(&Url::parse("http://169.254.169.254/latest/meta-data/").unwrap()));
        assert!(is_private_or_loopback_url(&Url::parse("http://localhost:8080/x").unwrap()));
        assert!(!is_allowed_upstream_target(
            &Url::parse("http://127.0.0.1:6412/status").unwrap(),
            false,
            Some("http://127.0.0.1:9999"),
        ));
        assert!(!is_allowed_upstream_target(
            &Url::parse("http://127.0.0.1:9999/self").unwrap(),
            true,
            Some("http://127.0.0.1:9999"),
        ));

        let headers = build_upstream_headers(
            Some("Referer: https://watch.example\nAuthorization: Bearer topsecret"),
            Some("sid=secret"),
        );
        let same_origin = Url::parse("https://cdn.example.com/child.m3u8").unwrap();
        let cross_origin = Url::parse("https://other.example.net/child.m3u8").unwrap();
        let same_scoped = headers_for_upstream_target(&headers, &remote_root, &same_origin);
        assert!(same_scoped.contains_key(header::COOKIE));
        assert!(same_scoped.contains_key(header::AUTHORIZATION));
        let cross_scoped = headers_for_upstream_target(&headers, &remote_root, &cross_origin);
        assert!(!cross_scoped.contains_key(header::COOKIE));
        assert!(!cross_scoped.contains_key(header::AUTHORIZATION));
        assert!(cross_scoped.contains_key(header::REFERER));
    }

    #[tokio::test]
    async fn local_manifest_proxy_serves_rewritten_hls_enforces_child_allowlist_and_skips_html() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let upstream_app = Router::new()
            .route(
                "/master.m3u8",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")],
                        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg0.ts\n#EXT-X-ENDLIST\n",
                    )
                }),
            )
            .route(
                "/extensionless-hls",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")],
                        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg0.ts\n#EXT-X-ENDLIST\n",
                    )
                }),
            )
            .route(
                "/watch",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                        "<html><body>Video page</body></html>",
                    )
                }),
            );
        let (up_tx, up_rx) = oneshot::channel::<()>();
        tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream_app)
                .with_graceful_shutdown(async move {
                    let _ = up_rx.await;
                })
                .await;
        });

        // HTML webpage must NOT activate the manifest proxy (returns Ok(None)).
        let html_handle = ManifestProxyHandle::start_if_manifest(ManifestProxyConfig {
            manifest_url: format!("http://127.0.0.1:{upstream_port}/watch?v=1"),
            headers: None,
            cookies: None,
            user_agent: None,
            proxy: Some(String::new()),
            proxy_bypass: String::new(),
            options: ManifestRewriteOptions {
                append_url_params: true,
                ..Default::default()
            },
        })
        .await
        .unwrap();
        assert!(html_handle.is_none());

        // Extensionless HLS endpoint (detected by Content-Type) MUST activate proxy.
        let extless_handle = ManifestProxyHandle::start_if_manifest(ManifestProxyConfig {
            manifest_url: format!("http://127.0.0.1:{upstream_port}/extensionless-hls?sig=ok"),
            headers: None,
            cookies: None,
            user_agent: None,
            proxy: Some(String::new()),
            proxy_bypass: String::new(),
            options: ManifestRewriteOptions {
                append_url_params: true,
                ..Default::default()
            },
        })
        .await
        .unwrap()
        .expect("extensionless HLS should activate proxy");
        assert!(extless_handle.manifest_url().ends_with("/manifest.m3u8"));
        extless_handle.shutdown();

        let key = vec![0xAB; 16];
        let handle = ManifestProxyHandle::start_if_manifest(ManifestProxyConfig {
            manifest_url: format!("http://127.0.0.1:{upstream_port}/master.m3u8?sig=hello"),
            headers: None,
            cookies: None,
            user_agent: None,
            proxy: Some(String::new()),
            proxy_bypass: String::new(),
            options: ManifestRewriteOptions {
                append_url_params: true,
                root_query_pairs: Vec::new(),
                ad_keywords: Vec::new(),
                selected_dash_periods: Vec::new(),
                hls_custom_key_bytes: Some(key.clone()),
                hls_custom_iv_hex: Some("00000000000000000000000000000002".into()),
            },
        })
        .await
        .unwrap()
        .expect("direct m3u8 should activate proxy");

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let manifest_resp = client.get(handle.manifest_url()).send().await.unwrap();
        assert_eq!(manifest_resp.status(), StatusCode::OK);
        let body = manifest_resp.text().await.unwrap();
        assert!(body.contains(&format!(
            "http://127.0.0.1:{upstream_port}/seg0.ts?sig=hello"
        )));
        assert!(body.contains("/hls-key\",IV=0x00000000000000000000000000000002"));

        // Arbitrary unregistered /child?u=... must be rejected with 403 Forbidden.
        let unreg_child_url = handle.manifest_url().replace(
            "/manifest.m3u8",
            &format!("/child?u=http%3A%2F%2F127.0.0.1%3A{upstream_port}%2Fwatch"),
        );
        let unreg_resp = client.get(&unreg_child_url).send().await.unwrap();
        assert_eq!(unreg_resp.status(), StatusCode::FORBIDDEN);

        let key_url = handle
            .manifest_url()
            .replace("/manifest.m3u8", "/hls-key");
        let key_resp = client.get(&key_url).send().await.unwrap();
        assert_eq!(key_resp.status(), StatusCode::OK);
        assert_eq!(key_resp.bytes().await.unwrap().as_ref(), key.as_slice());

        let parsed = Url::parse(&key_url).unwrap();
        let bad_key_url = format!(
            "http://127.0.0.1:{}/wrongtoken/hls-key",
            parsed.port().unwrap()
        );
        let bad_resp = client.get(&bad_key_url).send().await.unwrap();
        assert_eq!(bad_resp.status(), StatusCode::FORBIDDEN);

        handle.shutdown();
        let _ = up_tx.send(());
    }
}
