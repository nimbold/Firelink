//! Shared network-target policy and route plumbing.
//!
//! Hostname resolution is deliberately not part of URL policy. The selected
//! route (the OS/TUN resolver, an explicit proxy, or the consumer's own
//! resolver) owns that decision. Only literal local targets and reserved local
//! names are rejected here.

use std::net::IpAddr;

use reqwest::{ClientBuilder, Proxy, Url};

pub(crate) const ARIA2_FIRELINK_REVISION: &str = "firelink-native-dns-v1";
pub(crate) const ARIA2_DNS_RESOLVER: &str = "native-async";
pub(crate) const ARIA2_NETWORK_TARGET_POLICY: &str = "firelink-v1";
pub(crate) const ARIA2_NETWORK_TARGET_POLICY_DIGEST: &str =
    "sha256:064503d30f1a043e79113f7e44ddfb517fbf2c578a332896355180743eaf1705";

/// Select Aria2's standard resolver path for a transfer.
///
/// This is deliberately the production default: hostname resolution remains
/// owned by the OS/TUN route and stock Aria2 builds remain usable. Remove the
/// optional Firelink-only fields as well so a caller cannot accidentally carry
/// alternate-resolver options into a system-resolver request.
pub(crate) fn apply_aria2_system_resolver(
    options: &mut serde_json::Map<String, serde_json::Value>,
) {
    options.insert("async-dns".to_string(), serde_json::json!("false"));
    options.remove("dns-resolver");
    options.remove("network-target-policy");
}

/// Select the system resolver for a transfer on a daemon that has already
/// advertised the optional Firelink route contract.
///
/// The custom daemon's default target policy is route-aware and would still
/// reject private answers if the policy were merely omitted. Set it to `none`
/// explicitly for the system-resolver route; stock daemons never receive this
/// optional field.
pub(crate) fn apply_aria2_system_resolver_for_daemon(
    options: &mut serde_json::Map<String, serde_json::Value>,
    firelink_route_contract_available: bool,
) {
    apply_aria2_system_resolver(options);
    if firelink_route_contract_available {
        options.insert(
            "network-target-policy".to_string(),
            serde_json::json!("none"),
        );
    }
}

/// Select the optional Firelink-patched Aria2 resolver and target policy for a
/// transfer. Callers must first attest the daemon capabilities with
/// `aria2_route_capability_error`.
pub(crate) fn apply_aria2_route_contract(
    options: &mut serde_json::Map<String, serde_json::Value>,
) {
    options.insert("async-dns".to_string(), serde_json::json!("true"));
    options.insert(
        "dns-resolver".to_string(),
        serde_json::json!(ARIA2_DNS_RESOLVER),
    );
    options.insert(
        "network-target-policy".to_string(),
        serde_json::json!(ARIA2_NETWORK_TARGET_POLICY),
    );
}

/// Select the appropriate resolver options for a transfer based on whether the
/// running Aria2 daemon advertises the Firelink route contract.
///
/// When the Firelink route contract is available, transfers MUST use the
/// native-async resolver (`dns-resolver=native-async`, `async-dns=true`,
/// `network-target-policy=firelink-v1`). This executes the OS resolver
/// (`getaddrinfo`) on asynchronous worker threads, fully honoring TUN, VPN,
/// and proxy routes (e.g. Shadowrocket, Happ, Sing-box, V2RayN) without
/// blocking Aria2's single-threaded event loop or its RPC server.
///
/// When the route contract is unavailable (stock Aria2 builds), Firelink falls
/// back to standard system resolver options (`async-dns=false`) without
/// passing custom options that would be rejected by stock binaries.
pub(crate) fn apply_aria2_transfer_resolver(
    options: &mut serde_json::Map<String, serde_json::Value>,
    route_contract_available: bool,
) {
    if route_contract_available {
        apply_aria2_route_contract(options);
    } else {
        apply_aria2_system_resolver_for_daemon(options, false);
    }
}


fn has_string_capability(version: &serde_json::Value, field: &str, expected: &str) -> bool {
    version
        .get(field)
        .and_then(serde_json::Value::as_array)
        .is_some_and(|values| values.iter().any(|value| value.as_str() == Some(expected)))
}

/// Verify that an Aria2 daemon exposes the optional Firelink route features.
///
/// The selected resolver and policy are intentionally not checked here: the
/// daemon starts in system-resolver mode and the alternate settings are
/// applied only to an individual fallback transfer.
pub(crate) fn aria2_route_capability_error(version: &serde_json::Value) -> Option<String> {
    let async_dns = version
        .get("enabledFeatures")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|features| {
            features
                .iter()
                .any(|feature| feature.as_str() == Some("Async DNS"))
        });
    if !async_dns {
        return Some("bundled aria2 does not support asynchronous DNS".to_string());
    }

    for (field, expected, label) in [
        ("firelinkRevision", ARIA2_FIRELINK_REVISION, "Firelink engine revision"),
        (
            "firelinkNetworkTargetPolicyDigest",
            ARIA2_NETWORK_TARGET_POLICY_DIGEST,
            "network target policy digest",
        ),
    ] {
        if version.get(field).and_then(serde_json::Value::as_str) != Some(expected) {
            return Some(format!("bundled aria2 has an incompatible {label}"));
        }
    }
    if !has_string_capability(version, "firelinkDnsResolvers", ARIA2_DNS_RESOLVER) {
        return Some("bundled aria2 does not expose the native DNS resolver".to_string());
    }
    if !has_string_capability(
        version,
        "firelinkNetworkTargetPolicies",
        ARIA2_NETWORK_TARGET_POLICY,
    ) {
        return Some("bundled aria2 does not expose the network target policy".to_string());
    }
    None
}

/// Verify that the optional Firelink route settings are active for the
/// current transfer/daemon option scope.
#[cfg(test)]
pub(crate) fn aria2_route_contract_error(version: &serde_json::Value) -> Option<String> {
    if let Some(error) = aria2_route_capability_error(version) {
        return Some(error);
    }
    if version
        .get("firelinkDnsResolver")
        .and_then(serde_json::Value::as_str)
        != Some(ARIA2_DNS_RESOLVER)
    {
        return Some("bundled aria2 is not using the native DNS resolver".to_string());
    }
    if version
        .get("firelinkNetworkTargetPolicy")
        .and_then(serde_json::Value::as_str)
        != Some(ARIA2_NETWORK_TARGET_POLICY)
    {
        return Some("bundled aria2 is not using the network target policy".to_string());
    }
    if version
        .get("firelinkNetworkTargetPolicyEnforced")
        .and_then(serde_json::Value::as_bool)
        != Some(true)
    {
        return Some("bundled aria2 is not enforcing the network target policy".to_string());
    }
    None
}

/// Verify the standard RPC response needed by every supported Aria2 build.
pub(crate) fn aria2_baseline_error(version: &serde_json::Value) -> Option<String> {
    if version
        .get("version")
        .and_then(serde_json::Value::as_str)
        .is_none_or(|value| value.trim().is_empty())
    {
        return Some("bundled aria2 returned an invalid version response".to_string());
    }
    None
}

#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/bindings/")]
pub struct ProxyTestResult {
    pub ok: bool,
    #[ts(type = "number | null")]
    pub latency_ms: Option<u64>,
    pub detail: String,
}

pub(crate) fn sanitize_proxy_bypass(raw: &str) -> String {
    let mut normalized = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\r' | '\n' | '\t' => normalized.push(','),
            c if c.is_control() => {}
            c => normalized.push(c),
        }
    }
    normalized
        .split([',', ';', ' '])
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

pub(crate) fn parse_proxy_bypass_entries(raw: &str) -> Vec<String> {
    raw.split([',', ';', '\r', '\n', '\t', ' '])
        .map(str::trim)
        .filter(|entry| !entry.is_empty() && !entry.chars().any(char::is_control))
        .map(|entry| entry.to_ascii_lowercase())
        .collect()
}

fn split_bypass_host_and_port(rule: &str) -> Option<(&str, Option<u16>)> {
    if let Some(rest) = rule.strip_prefix('[') {
        let (ip, tail) = rest.split_once(']')?;
        if tail.is_empty() {
            return Some((ip, None));
        }
        let port = tail
            .strip_prefix(':')
            .and_then(|p| p.parse::<u16>().ok())
            .filter(|&p| p > 0)?;
        return Some((ip, Some(port)));
    }
    // Only split host:port when there is a single colon (otherwise it is a bare IPv6 literal).
    if rule.matches(':').count() == 1 {
        let (host, port_str) = rule.split_once(':')?;
        let port = port_str.parse::<u16>().ok().filter(|&p| p > 0)?;
        return Some((host, Some(port)));
    }
    Some((rule, None))
}

fn ip_matches_cidr(ip: std::net::IpAddr, cidr: &str) -> bool {
    let Some((net_str, prefix_str)) = cidr.split_once('/') else {
        return false;
    };
    let Ok(net_ip) = net_str
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .parse::<std::net::IpAddr>()
    else {
        return false;
    };
    let Ok(prefix_len) = prefix_str.trim().parse::<u32>() else {
        return false;
    };
    match (ip, net_ip) {
        (std::net::IpAddr::V4(addr), std::net::IpAddr::V4(net)) if prefix_len <= 32 => {
            let mask = if prefix_len == 0 {
                0u32
            } else {
                !0u32 << (32 - prefix_len)
            };
            (u32::from(addr) & mask) == (u32::from(net) & mask)
        }
        (std::net::IpAddr::V6(addr), std::net::IpAddr::V6(net)) if prefix_len <= 128 => {
            let mask = if prefix_len == 0 {
                0u128
            } else {
                !0u128 << (128 - prefix_len)
            };
            (u128::from(addr) & mask) == (u128::from(net) & mask)
        }
        _ => false,
    }
}

pub(crate) fn host_matches_proxy_bypass_with_port(
    host: &str,
    port: Option<u16>,
    bypass_raw: &str,
) -> bool {
    let normalized_host = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if normalized_host.is_empty() {
        return false;
    }
    let parsed_ip = normalized_host.parse::<std::net::IpAddr>().ok();
    for rule in parse_proxy_bypass_entries(bypass_raw) {
        if rule == "*" {
            return true;
        }
        if rule == "<local>" {
            if parsed_ip.is_none() && !normalized_host.contains('.') {
                return true;
            }
            continue;
        }
        if rule.contains('/') {
            if let Some(ip) = parsed_ip {
                if ip_matches_cidr(ip, &rule) {
                    return true;
                }
            }
            continue;
        }
        let Some((rule_host, rule_port)) = split_bypass_host_and_port(&rule) else {
            continue;
        };
        if let Some(required_port) = rule_port {
            if port != Some(required_port) {
                continue;
            }
        }
        let pattern = rule_host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .trim_start_matches("*.")
            .trim_start_matches('.')
            .trim_end_matches('.');
        if pattern.is_empty() {
            continue;
        }
        if let (Some(host_ip), Ok(rule_ip)) = (parsed_ip, pattern.parse::<std::net::IpAddr>()) {
            if host_ip == rule_ip {
                return true;
            }
            continue;
        }
        if parsed_ip.is_some() {
            continue;
        }
        if normalized_host == pattern || normalized_host.ends_with(&format!(".{pattern}")) {
            return true;
        }
    }
    false
}

#[cfg(test)]
pub(crate) fn host_matches_proxy_bypass(host: &str, bypass_raw: &str) -> bool {
    host_matches_proxy_bypass_with_port(host, None, bypass_raw)
}

pub(crate) fn url_matches_proxy_bypass(raw_url: &str, bypass_raw: &str) -> bool {
    if bypass_raw.trim().is_empty() {
        return false;
    }
    let Ok(parsed) = Url::parse(raw_url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    host_matches_proxy_bypass_with_port(host, parsed.port_or_known_default(), bypass_raw)
}

pub(crate) fn apply_proxy_bypass_for_url(
    proxy: Option<String>,
    raw_url: &str,
    bypass_raw: &str,
) -> Option<String> {
    if let Some(ref value) = proxy {
        let trimmed = value.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
            return Some(value.clone());
        }
    }
    if bypass_raw.trim().is_empty() {
        return proxy;
    }
    if url_matches_proxy_bypass(raw_url, bypass_raw) {
        return Some("none".to_string());
    }
    proxy
}

/// Format Firelink's bypass list into Aria2's `--no-proxy` comma-separated syntax.
/// Aria2 matches `.domain` only for subdomains and `domain` only for exact hosts,
/// so wildcard/domain rules emit both forms to match Firelink's semantics.
pub(crate) fn aria2_no_proxy_value(bypass_raw: &str) -> Option<String> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push_unique = |entry: String| {
        if !entry.is_empty() && seen.insert(entry.clone()) {
            out.push(entry);
        }
    };
    for rule in parse_proxy_bypass_entries(bypass_raw) {
        if rule == "*" || rule == "<local>" {
            continue;
        }
        if rule.contains('/') {
            // Aria2 natively supports IP/CIDR entries in `no-proxy`.
            let (net, prefix) = match rule.split_once('/') {
                Some(pair) => pair,
                None => continue,
            };
            let clean_net = net.trim().trim_start_matches('[').trim_end_matches(']');
            let Ok(parsed_ip) = clean_net.parse::<std::net::IpAddr>() else {
                continue;
            };
            let Ok(prefix_len) = prefix.trim().parse::<u32>() else {
                continue;
            };
            let max_prefix = match parsed_ip {
                std::net::IpAddr::V4(_) => 32,
                std::net::IpAddr::V6(_) => 128,
            };
            if prefix_len <= max_prefix {
                push_unique(format!("{parsed_ip}/{prefix_len}"));
            }
            continue;
        }
        let Some((rule_host, rule_port)) = split_bypass_host_and_port(&rule) else {
            continue;
        };
        // Aria2's no-proxy does not scope by port; skip port-scoped rules here
        // so we don't over-bypass other ports on the same host.
        if rule_port.is_some() {
            continue;
        }
        let pattern = rule_host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .trim_start_matches("*.")
            .trim_start_matches('.')
            .trim_end_matches('.');
        if pattern.is_empty() {
            continue;
        }
        if let Ok(parsed_ip) = pattern.parse::<std::net::IpAddr>() {
            push_unique(parsed_ip.to_string());
        } else {
            push_unique(pattern.to_string());
            push_unique(format!(".{pattern}"));
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out.join(","))
    }
}

pub(crate) fn proxy_bypass_has_wildcard_all(bypass_raw: &str) -> bool {
    parse_proxy_bypass_entries(bypass_raw)
        .iter()
        .any(|entry| entry == "*")
}

fn proxy_bypass_requires_custom_matcher(bypass_raw: &str) -> bool {
    parse_proxy_bypass_entries(bypass_raw).iter().any(|entry| {
        entry == "<local>"
            || (!entry.contains('/')
                && split_bypass_host_and_port(entry).is_some_and(|(_, port)| port.is_some()))
    })
}

fn url_from_proxy_intercept(
    intercept: &hyper_util::client::proxy::matcher::Intercept,
) -> Option<Url> {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let mut proxy_url = Url::parse(&intercept.uri().to_string()).ok()?;
    if let Some((user, pass)) = intercept.raw_auth() {
        let _ = proxy_url.set_username(user);
        let _ = proxy_url.set_password(Some(pass));
    } else if let Some(basic) = intercept
        .basic_auth()
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Basic "))
    {
        if let Ok(decoded) = STANDARD.decode(basic.trim()) {
            if let Ok(text) = std::str::from_utf8(&decoded) {
                if let Some((user, pass)) = text.split_once(':') {
                    let _ = proxy_url.set_username(user);
                    let _ = proxy_url.set_password(Some(pass));
                }
            }
        }
    }
    Some(proxy_url)
}

/// Format Firelink's bypass list for `NO_PROXY` / `no_proxy` environment variables
/// consumed by subprocesses like `yt-dlp`.
pub(crate) fn env_no_proxy_value(bypass_raw: &str) -> Option<String> {
    if proxy_bypass_has_wildcard_all(bypass_raw) {
        return Some("*".to_string());
    }
    aria2_no_proxy_value(bypass_raw)
}

/// Merge Firelink's bypass list with any inherited process `NO_PROXY` when the
/// caller uses `NetworkRoute::Inherited` so existing system exclusions are not
/// clobbered.
pub(crate) fn merged_env_no_proxy_value(bypass_raw: &str, inherit_env: bool) -> Option<String> {
    let firelink = env_no_proxy_value(bypass_raw);
    if !inherit_env {
        return firelink;
    }
    let inherited = std::env::var("NO_PROXY")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| std::env::var("no_proxy").ok().filter(|v| !v.trim().is_empty()));
    match (inherited, firelink) {
        (_, Some(fl)) if fl == "*" => Some("*".to_string()),
        (Some(inh), Some(fl)) => Some(format!("{inh},{fl}")),
        (None, Some(fl)) => Some(fl),
        (Some(_), None) => None, // Leave process env untouched.
        (None, None) => None,
    }
}

pub(crate) fn reqwest_no_proxy_from_bypass(bypass_raw: &str) -> Option<reqwest::NoProxy> {
    let formatted = env_no_proxy_value(bypass_raw)?;
    reqwest::NoProxy::from_string(&formatted)
}

pub(crate) async fn load_proxy_bypass<R: tauri::Runtime>(app_handle: &tauri::AppHandle<R>) -> String {
    let app = app_handle.clone();
    tokio::task::spawn_blocking(move || {
        crate::settings::load_settings(&app)
            .ok()
            .map(|settings| settings.proxy_bypass)
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default()
}

pub(crate) async fn effective_proxy_for_url(
    app_handle: &tauri::AppHandle,
    proxy: Option<String>,
    raw_url: &str,
) -> Option<String> {
    if let Some(ref value) = proxy {
        let trimmed = value.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
            return Some(value.clone());
        }
    }
    let bypass_raw = load_proxy_bypass(app_handle).await;
    apply_proxy_bypass_for_url(proxy, raw_url, &bypass_raw)
}

fn extract_explicit_proxy_port(raw_url: &str) -> Option<u16> {
    let after_scheme = raw_url.split_once("://")?.1;
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
    if let Some(rest) = host_port.strip_prefix('[') {
        let (_, tail) = rest.split_once(']')?;
        tail.strip_prefix(':')?.parse::<u16>().ok()
    } else if host_port.matches(':').count() == 1 {
        host_port.split_once(':')?.1.parse::<u16>().ok()
    } else {
        None
    }
}

#[tauri::command]
pub async fn test_proxy_connection(
    caller: tauri::WebviewWindow,
    proxy: String,
) -> Result<ProxyTestResult, String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    crate::properties_window::ensure_main_window(&caller)?;
    let trimmed = proxy.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
        return Err("Enter a proxy address to test.".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("Invalid proxy address.".to_string());
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| "Invalid proxy URL. Include a valid scheme, host, and port.".to_string())?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if !matches!(
        scheme.as_str(),
        "http" | "https" | "socks4" | "socks4a" | "socks5" | "socks5h"
    ) {
        return Err("Unsupported proxy scheme. Use http://, https://, or socks5://.".to_string());
    }
    let host = parsed
        .host_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Proxy URL must include a host.".to_string())?;
    let default_port = match scheme.as_str() {
        "https" => 443,
        "socks4" | "socks4a" | "socks5" | "socks5h" => 1080,
        _ => 8080,
    };
    // WHATWG Url::parse normalizes default scheme ports (e.g. :80 on http://)
    // to port() == None; inspect the raw authority so explicit :80 is preserved.
    let port = parsed
        .port()
        .or_else(|| extract_explicit_proxy_port(trimmed))
        .unwrap_or(default_port);
    if port == 0 {
        return Err("Proxy port must be between 1 and 65535.".to_string());
    }
    let has_credentials = !parsed.username().is_empty() || parsed.password().is_some();
    let connect_target = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    let started = std::time::Instant::now();
    let deadline = std::time::Duration::from_secs(5);
    let mut stream = match tokio::time::timeout(deadline, tokio::net::TcpStream::connect(&connect_target)).await {
        Ok(Ok(stream)) => stream,
        Ok(Err(error)) => {
            return Ok(ProxyTestResult {
                ok: false,
                latency_ms: None,
                detail: crate::redact_sensitive_text(&format!("Could not reach proxy: {error}")),
            });
        }
        Err(_) => {
            return Ok(ProxyTestResult {
                ok: false,
                latency_ms: None,
                detail: "Proxy connection timed out after 5 seconds.".to_string(),
            });
        }
    };

    let remaining = deadline.saturating_sub(started.elapsed());
    if matches!(scheme.as_str(), "socks5" | "socks5h") {
        let greeting: &[u8] = if has_credentials {
            &[0x05, 0x02, 0x00, 0x02]
        } else {
            &[0x05, 0x01, 0x00]
        };
        let handshake = tokio::time::timeout(remaining, async {
            stream.write_all(greeting).await?;
            let mut reply = [0u8; 2];
            stream.read_exact(&mut reply).await?;
            Ok::<[u8; 2], std::io::Error>(reply)
        })
        .await;
        match handshake {
            Ok(Ok([0x05, 0xFF])) => {
                return Ok(ProxyTestResult {
                    ok: false,
                    latency_ms: Some(started.elapsed().as_millis() as u64),
                    detail: format!("SOCKS5 proxy on port {port} rejected the authentication method."),
                });
            }
            Ok(Ok([0x05, _])) => {}
            Ok(Ok(_)) => {
                return Ok(ProxyTestResult {
                    ok: false,
                    latency_ms: Some(started.elapsed().as_millis() as u64),
                    detail: format!("Port {port} did not respond as a SOCKS5 proxy."),
                });
            }
            Ok(Err(error)) => {
                return Ok(ProxyTestResult {
                    ok: false,
                    latency_ms: None,
                    detail: crate::redact_sensitive_text(&format!(
                        "SOCKS5 handshake failed: {error}"
                    )),
                });
            }
            Err(_) => {
                return Ok(ProxyTestResult {
                    ok: false,
                    latency_ms: None,
                    detail: "SOCKS5 proxy handshake timed out.".to_string(),
                });
            }
        }
    } else if scheme == "http" {
        let probe = b"HEAD http://proxy-check.invalid/ HTTP/1.1\r\nHost: proxy-check.invalid\r\nConnection: close\r\n\r\n";
        let handshake = tokio::time::timeout(remaining, async {
            stream.write_all(probe).await?;
            let mut reply = [0u8; 64];
            let read = stream.read(&mut reply).await?;
            Ok::<Vec<u8>, std::io::Error>(reply[..read].to_vec())
        })
        .await;
        match handshake {
            Ok(Ok(bytes)) if !bytes.is_empty() => {
                let head = String::from_utf8_lossy(&bytes);
                let first_line = head.lines().next().unwrap_or("");
                if !first_line.starts_with("HTTP/1.") && !first_line.starts_with("HTTP/2") {
                    return Ok(ProxyTestResult {
                        ok: false,
                        latency_ms: Some(started.elapsed().as_millis() as u64),
                        detail: format!("Port {port} did not respond as an HTTP proxy."),
                    });
                }
                if first_line.contains(" 407 ") && !has_credentials {
                    return Ok(ProxyTestResult {
                        ok: false,
                        latency_ms: Some(started.elapsed().as_millis() as u64),
                        detail: format!("HTTP proxy on port {port} requires authentication."),
                    });
                }
            }
            Ok(Ok(_)) => {
                return Ok(ProxyTestResult {
                    ok: false,
                    latency_ms: Some(started.elapsed().as_millis() as u64),
                    detail: format!("Port {port} closed the connection before sending an HTTP proxy response."),
                });
            }
            Ok(Err(error)) => {
                return Ok(ProxyTestResult {
                    ok: false,
                    latency_ms: None,
                    detail: crate::redact_sensitive_text(&format!(
                        "HTTP proxy probe failed: {error}"
                    )),
                });
            }
            Err(_) => {
                return Ok(ProxyTestResult {
                    ok: false,
                    latency_ms: None,
                    detail: "HTTP proxy probe timed out.".to_string(),
                });
            }
        }
    }

    Ok(ProxyTestResult {
        ok: true,
        latency_ms: Some(started.elapsed().as_millis() as u64),
        detail: format!("Connected to {scheme} proxy on port {port}."),
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NetworkRoute {
    /// Preserve reqwest's normal environment/OS route selection.
    Inherited,
    /// Bypass configured/environment proxies and use the direct OS route.
    Direct,
    /// Route the consumer through this configured proxy.
    Proxy(String),
}

impl NetworkRoute {
    pub(crate) fn from_proxy(proxy: Option<&str>) -> Self {
        match proxy.map(str::trim) {
            None => Self::Inherited,
            Some(value) if value.is_empty() || value.eq_ignore_ascii_case("none") => Self::Direct,
            Some(value) => Self::Proxy(value.to_string()),
        }
    }

    /// Returns true when direct-route network fallbacks (alternate resolver,
    /// IPv4-only retry) are safe to apply: explicit `Direct` routes, or
    /// `Inherited` routes when no process proxy environment variable is active.
    pub(crate) fn allows_direct_fallback(&self) -> bool {
        match self {
            Self::Direct => true,
            Self::Proxy(_) => false,
            Self::Inherited => {
                const PROXY_ENV_VARS: [&str; 6] = [
                    "HTTP_PROXY",
                    "http_proxy",
                    "HTTPS_PROXY",
                    "https_proxy",
                    "ALL_PROXY",
                    "all_proxy",
                ];
                !PROXY_ENV_VARS
                    .iter()
                    .any(|key| std::env::var(key).ok().is_some_and(|v| !v.trim().is_empty()))
            }
        }
    }

    pub(crate) fn configure_reqwest(
        &self,
        builder: ClientBuilder,
    ) -> Result<ClientBuilder, String> {
        self.configure_reqwest_with_bypass(builder, "")
    }

    pub(crate) fn configure_reqwest_with_bypass(
        &self,
        builder: ClientBuilder,
        proxy_bypass: &str,
    ) -> Result<ClientBuilder, String> {
        match self {
            Self::Inherited => {
                if proxy_bypass_has_wildcard_all(proxy_bypass) {
                    Ok(builder.no_proxy())
                } else if !parse_proxy_bypass_entries(proxy_bypass).is_empty() {
                    let matcher = std::sync::Arc::new(
                        hyper_util::client::proxy::matcher::Matcher::from_system(),
                    );
                    let bypass = proxy_bypass.to_string();
                    Ok(builder.proxy(Proxy::custom(move |url| {
                        if url_matches_proxy_bypass(url.as_str(), &bypass) {
                            return None;
                        }
                        let uri: http::Uri = url.as_str().parse().ok()?;
                        let intercepted = matcher.intercept(&uri)?;
                        url_from_proxy_intercept(&intercepted)
                    })))
                } else {
                    Ok(builder)
                }
            }
            Self::Direct => Ok(builder.no_proxy()),
            Self::Proxy(value) => {
                if proxy_bypass_has_wildcard_all(proxy_bypass) {
                    return Ok(builder.no_proxy());
                }
                if proxy_bypass_requires_custom_matcher(proxy_bypass) {
                    hyper_util::client::proxy::matcher::Matcher::builder()
                        .all(value.as_str())
                        .build_strict()
                        .map_err(|error| {
                            crate::redact_sensitive_text(&format!("invalid proxy setting: {error}"))
                        })?;
                    let proxy_url = Url::parse(value)
                        .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;
                    let bypass = proxy_bypass.to_string();
                    return Ok(builder.proxy(Proxy::custom(move |url| {
                        if url_matches_proxy_bypass(url.as_str(), &bypass) {
                            None
                        } else {
                            Some(proxy_url.clone())
                        }
                    })));
                }
                let mut proxy = Proxy::all(value)
                    .map_err(|error| crate::redact_sensitive_text(&error.to_string()))?;
                if let Some(no_proxy) = reqwest_no_proxy_from_bypass(proxy_bypass) {
                    proxy = proxy.no_proxy(Some(no_proxy));
                }
                Ok(builder.proxy(proxy))
            }
        }
    }

    /// Translate the route into Aria2's all-proxy option without changing the
    /// target hostname. Aria2 accepts HTTP-family proxy endpoints for normal
    /// transfers; reqwest and yt-dlp consumers may still retain SOCKS routes.
    pub(crate) fn aria2_proxy_value(&self) -> Result<Option<String>, String> {
        match self {
            Self::Inherited => Ok(None),
            Self::Direct => Ok(Some(String::new())),
            Self::Proxy(value) => {
                if value.chars().any(char::is_control) {
                    return Err(
                        "invalid Aria2 proxy URL: control characters are not allowed".to_string(),
                    );
                }
                let parsed = Url::parse(value).map_err(|error| {
                    crate::redact_sensitive_text(&format!("invalid Aria2 proxy URL: {error}"))
                })?;
                if parsed.host_str().is_none_or(str::is_empty) {
                    return Err("invalid Aria2 proxy URL: proxy must include a host".to_string());
                }
                let is_socks = parsed.scheme().eq_ignore_ascii_case("socks")
                    || parsed.scheme().to_ascii_lowercase().starts_with("socks");
                if is_socks {
                    return Err(
                        "This transfer type does not support the configured SOCKS proxy. Direct HTTP/HTTPS file downloads support SOCKS5."
                            .to_string(),
                    );
                }
                if !matches!(parsed.scheme(), "http" | "https" | "ftp") {
                    return Err(
                        "Aria2 proxy must use an HTTP, HTTPS, or FTP proxy URL".to_string(),
                    );
                }
                Ok(Some(value.clone()))
            }
        }
    }

    /// Translate the route into yt-dlp's explicit proxy argument. `None`
    /// means inherit the process/OS route; an empty value deliberately disables
    /// inherited proxies for an explicit direct route.
    pub(crate) fn ytdlp_proxy_value(&self) -> Option<&str> {
        match self {
            Self::Inherited => None,
            Self::Direct => Some(""),
            Self::Proxy(value) => Some(value),
        }
    }

    pub(crate) fn label(&self) -> &'static str {
        match self {
            Self::Inherited => "inherited",
            Self::Direct => "direct",
            Self::Proxy(_) => "configured",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CredentialPolicy {
    Allow,
    Reject(&'static str),
}

/// Validate a parsed URL without resolving its hostname.
pub(crate) fn validate_url(
    parsed: &Url,
    allowed_schemes: &[&str],
    credentials: CredentialPolicy,
) -> Result<(), String> {
    if !allowed_schemes
        .iter()
        .any(|scheme| parsed.scheme() == *scheme)
    {
        return Err("Unsupported URL scheme".to_string());
    }

    let host = parsed
        .host_str()
        .filter(|host| !host.trim().is_empty())
        .ok_or_else(|| "SSRF blocked: No host".to_string())?;

    if let CredentialPolicy::Reject(message) = credentials {
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(message.to_string());
        }
    }

    validate_host(host)
}

pub(crate) fn parse_and_validate_url(
    raw: &str,
    allowed_schemes: &[&str],
    credentials: CredentialPolicy,
) -> Result<Url, String> {
    let parsed = Url::parse(raw).map_err(|_| "SSRF blocked: Invalid URL".to_string())?;
    validate_url(&parsed, allowed_schemes, credentials)?;
    Ok(parsed)
}

pub(crate) fn is_local_hostname(host: &str) -> bool {
    let normalized = host.trim().trim_end_matches('.').to_ascii_lowercase();
    normalized == "localhost"
        || matches!(normalized.as_str(), "local" | "broadcasthost")
        || normalized.ends_with(".localhost")
        || matches!(
            normalized.as_str(),
            "localhost.localdomain"
                | "localhost6"
                | "localhost6.localdomain6"
                | "ip6-localhost"
                | "ip6-loopback"
                | "ip6-allnodes"
                | "ip6-allrouters"
        )
        || normalized.ends_with(".local")
}

/// Validate a network hostname without asking the application to resolve it.
///
/// This is also used for hostname/port pairs embedded in Torrent metadata,
/// where no URL parser has normalized legacy numeric IPv4 spellings for us.
pub(crate) fn validate_host(host: &str) -> Result<(), String> {
    if host.is_empty()
        || host
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
    {
        return Err("SSRF blocked: Invalid host".to_string());
    }
    let normalized_host = host.trim_end_matches('.');
    let bracketed = normalized_host.starts_with('[') || normalized_host.ends_with(']');
    let normalized_host = match (
        normalized_host.starts_with('['),
        normalized_host.ends_with(']'),
    ) {
        (true, true) => &normalized_host[1..normalized_host.len() - 1],
        (false, false) => normalized_host,
        _ => return Err("SSRF blocked: Invalid host".to_string()),
    };
    if normalized_host.is_empty() {
        return Err("SSRF blocked: Invalid host".to_string());
    }
    if bracketed && (!normalized_host.contains(':') || parse_literal_ip(normalized_host).is_none())
    {
        return Err("SSRF blocked: Invalid host".to_string());
    }
    if is_local_hostname(normalized_host)
        || parse_literal_ip(normalized_host).is_some_and(is_blocked_network_address)
    {
        return Err("SSRF blocked: Private/local IP not allowed".to_string());
    }
    if normalized_host.contains(':') && parse_literal_ip(normalized_host).is_none() {
        return Err("SSRF blocked: Invalid host".to_string());
    }
    if !normalized_host.contains(':') && url::Host::parse(normalized_host).is_err() {
        return Err("SSRF blocked: Invalid host".to_string());
    }
    Ok(())
}

fn parse_literal_ip(host: &str) -> Option<IpAddr> {
    let host = host.trim_end_matches('.');
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Some(ip);
    }
    if let Some((address, _zone)) = host.split_once("%25") {
        if let Ok(ip) = address.parse::<IpAddr>() {
            return Some(ip);
        }
    }

    // URL parsers commonly canonicalize legacy IPv4 literals such as 127.1,
    // decimal IPv4, hexadecimal IPv4, and octal IPv4. Reuse that canonical
    // parser for raw Torrent node hosts so those spellings cannot bypass the
    // literal-target policy without performing DNS.
    let candidate = if host.contains(':') {
        format!("http://[{host}]/")
    } else {
        format!("http://{host}/")
    };
    let parsed = Url::parse(&candidate).ok()?;
    parsed.host_str()?.parse::<IpAddr>().ok()
}

pub(crate) fn is_blocked_network_address(ip: IpAddr) -> bool {
    if ip.is_loopback() || ip.is_multicast() || ip.is_unspecified() {
        return true;
    }
    match ip {
        IpAddr::V4(ipv4) => {
            let octets = ipv4.octets();
            octets[0] == 0
                || ipv4.is_private()
                || ipv4.is_link_local()
                || (octets[0] == 100 && octets[1] & 0xc0 == 0x40)
                || octets == [255, 255, 255, 255]
        }
        IpAddr::V6(ipv6) => {
            // Check both IPv4-mapped and deprecated IPv4-compatible forms;
            // either can encode a local IPv4 destination behind an IPv6
            // literal.
            ipv6.to_ipv4_mapped()
                .or_else(|| ipv6.to_ipv4())
                .is_some_and(|ipv4| is_blocked_network_address(ipv4.into()))
                || (ipv6.segments()[0] & 0xfe00) == 0xfc00
                || (ipv6.segments()[0] & 0xffc0) == 0xfe80
                || (ipv6.segments()[0] & 0xffc0) == 0xfec0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn validate(raw: &str, schemes: &[&str]) -> Result<(), String> {
        parse_and_validate_url(raw, schemes, CredentialPolicy::Allow).map(|_| ())
    }

    #[test]
    fn aria2_route_capabilities_are_distinct_from_active_options() {
        let valid = serde_json::json!({
            "version": "1.37.0",
            "enabledFeatures": ["Async DNS", "BitTorrent"],
            "firelinkRevision": ARIA2_FIRELINK_REVISION,
            "firelinkDnsResolver": "disabled",
            "firelinkDnsResolvers": [ARIA2_DNS_RESOLVER],
            "firelinkNetworkTargetPolicy": ARIA2_NETWORK_TARGET_POLICY,
            "firelinkNetworkTargetPolicies": ["none", ARIA2_NETWORK_TARGET_POLICY],
            "firelinkNetworkTargetPolicyDigest": ARIA2_NETWORK_TARGET_POLICY_DIGEST,
            "firelinkNetworkTargetPolicyEnforced": false,
        });
        assert_eq!(aria2_route_capability_error(&valid), None);
        assert!(aria2_route_contract_error(&valid).is_some());

        let mut active = valid.clone();
        active["firelinkDnsResolver"] = serde_json::json!(ARIA2_DNS_RESOLVER);
        active["firelinkNetworkTargetPolicyEnforced"] = serde_json::json!(true);
        assert_eq!(aria2_route_contract_error(&active), None);

        for field in [
            "firelinkRevision",
            "firelinkDnsResolvers",
            "firelinkNetworkTargetPolicies",
            "firelinkNetworkTargetPolicyDigest",
        ] {
            let mut invalid = active.clone();
            invalid.as_object_mut().unwrap().remove(field);
            assert!(aria2_route_capability_error(&invalid).is_some(), "{field}");
        }

        let mut wrong_digest = active.clone();
        wrong_digest["firelinkNetworkTargetPolicyDigest"] = serde_json::json!("sha256:wrong");
        assert!(aria2_route_contract_error(&wrong_digest).is_some());
        assert!(aria2_route_contract_error(&serde_json::json!({
            "enabledFeatures": ["BitTorrent"]
        }))
        .is_some());
    }

    #[test]
    fn aria2_route_options_are_explicit_per_transfer() {
        let mut options = serde_json::Map::new();
        apply_aria2_route_contract(&mut options);
        assert_eq!(options.get("async-dns"), Some(&serde_json::json!("true")));
        assert_eq!(
            options.get("dns-resolver"),
            Some(&serde_json::json!(ARIA2_DNS_RESOLVER))
        );
        assert_eq!(
            options.get("network-target-policy"),
            Some(&serde_json::json!(ARIA2_NETWORK_TARGET_POLICY))
        );
    }

    #[test]
    fn aria2_system_options_remove_optional_route_fields() {
        let mut options = serde_json::Map::from_iter([
            ("dns-resolver".to_string(), serde_json::json!(ARIA2_DNS_RESOLVER)),
            (
                "network-target-policy".to_string(),
                serde_json::json!(ARIA2_NETWORK_TARGET_POLICY),
            ),
        ]);
        apply_aria2_system_resolver(&mut options);
        assert_eq!(options.get("async-dns"), Some(&serde_json::json!("false")));
        assert!(!options.contains_key("dns-resolver"));
        assert!(!options.contains_key("network-target-policy"));
    }

    #[test]
    fn aria2_system_options_disable_the_custom_default_policy_only_when_attested() {
        let mut stock_options = serde_json::Map::new();
        apply_aria2_system_resolver_for_daemon(&mut stock_options, false);
        assert!(!stock_options.contains_key("network-target-policy"));

        let mut patched_options = serde_json::Map::new();
        apply_aria2_system_resolver_for_daemon(&mut patched_options, true);
        assert_eq!(
            patched_options.get("network-target-policy"),
            Some(&serde_json::json!("none"))
        );
        assert_eq!(patched_options.get("async-dns"), Some(&serde_json::json!("false")));
    }

    #[test]
    fn aria2_transfer_resolver_selects_route_contract_when_available_and_stock_otherwise() {
        let mut patched_options = serde_json::Map::new();
        apply_aria2_transfer_resolver(&mut patched_options, true);
        assert_eq!(
            patched_options.get("async-dns"),
            Some(&serde_json::json!("true"))
        );
        assert_eq!(
            patched_options.get("dns-resolver"),
            Some(&serde_json::json!(ARIA2_DNS_RESOLVER))
        );
        assert_eq!(
            patched_options.get("network-target-policy"),
            Some(&serde_json::json!(ARIA2_NETWORK_TARGET_POLICY))
        );

        let mut stock_options = serde_json::Map::new();
        apply_aria2_transfer_resolver(&mut stock_options, false);
        assert_eq!(
            stock_options.get("async-dns"),
            Some(&serde_json::json!("false"))
        );
        assert!(!stock_options.contains_key("dns-resolver"));
        assert!(!stock_options.contains_key("network-target-policy"));
    }

    #[test]
    fn stock_aria2_baseline_response_is_accepted_without_firelink_fields() {
        assert_eq!(
            aria2_baseline_error(&serde_json::json!({
                "version": "1.37.0",
                "enabledFeatures": ["Async DNS", "BitTorrent"],
            })),
            None
        );
        assert!(aria2_baseline_error(&serde_json::json!({})).is_some());
    }

    #[test]
    fn rejects_literal_local_and_mapped_addresses() {
        for raw in [
            "http://127.0.0.1/file",
            "http://0.0.0.1/file",
            "http://10.0.0.8/file",
            "http://100.64.0.1/file",
            "http://169.254.10.2/file",
            "http://255.255.255.255/file",
            "http://[::1]/file",
            "http://[::ffff:127.0.0.1]/file",
            "http://[::ffff:169.254.169.254]/file",
            "http://[fc00::1]/file",
            "http://[fe80::1]/file",
            "http://[fec0::1]/file",
            "http://127.0.0.1./file",
            // URL parsers commonly canonicalize these legacy IPv4 literal
            // spellings, but keep the policy test explicit so a parser
            // upgrade cannot turn them into SSRF bypasses.
            "http://127.1/file",
            "http://2130706433/file",
            "http://0x7f000001/file",
            "http://0177.0.0.1/file",
            "http://0/file",
        ] {
            assert_eq!(
                validate(raw, &["http", "https"]),
                Err("SSRF blocked: Private/local IP not allowed".to_string()),
                "{raw}"
            );
        }
    }

    #[test]
    fn rejects_localhost_aliases_without_dns() {
        for raw in [
            "http://localhost/file",
            "http://localhost./file",
            "http://media.localhost/file",
            "http://localhost.localdomain/file",
            "http://localhost6/file",
            "http://broadcasthost/file",
            "http://local/file",
            "http://printer.local/file",
        ] {
            assert_eq!(
                validate(raw, &["http", "https"]),
                Err("SSRF blocked: Private/local IP not allowed".to_string()),
                "{raw}"
            );
        }
    }

    #[test]
    fn rejects_scoped_link_local_literals() {
        assert!(matches!(
            validate("http://[fe80::1%25en0]/file", &["http", "https"]),
            Err(message) if message.contains("SSRF blocked")
        ));
    }

    #[test]
    fn public_hostname_validation_does_not_require_application_dns() {
        assert_eq!(
            validate(
                "https://this-host-does-not-resolve.invalid/file",
                &["http", "https"]
            ),
            Ok(())
        );
        assert_eq!(
            validate("https://[2001:db8::1]/file", &["http", "https"]),
            Ok(())
        );
        assert_eq!(
            validate_host("2001:db8::1"),
            Ok(()),
            "public IPv6 literals must remain usable without DNS"
        );
    }

    #[test]
    fn raw_hosts_reject_legacy_literals_without_resolving_public_names() {
        for host in ["127.1", "2130706433", "0x7f000001", "0177.0.0.1", "0"] {
            assert_eq!(
                validate_host(host),
                Err("SSRF blocked: Private/local IP not allowed".to_string()),
                "{host}"
            );
        }
        assert!(validate_host("node-does-not-resolve.invalid").is_ok());
    }

    #[test]
    fn route_mapping_preserves_direct_and_proxy_choices() {
        crate::ensure_reqwest_crypto_provider();
        assert_eq!(NetworkRoute::from_proxy(None), NetworkRoute::Inherited);
        assert_eq!(NetworkRoute::from_proxy(Some("none")), NetworkRoute::Direct);
        assert_eq!(NetworkRoute::from_proxy(Some("  ")), NetworkRoute::Direct);
        assert_eq!(
            NetworkRoute::from_proxy(Some("http://proxy.example:8080")),
            NetworkRoute::Proxy("http://proxy.example:8080".to_string())
        );
        assert_eq!(NetworkRoute::from_proxy(None).ytdlp_proxy_value(), None);
        assert_eq!(
            NetworkRoute::from_proxy(Some("none")).ytdlp_proxy_value(),
            Some("")
        );
        assert_eq!(
            NetworkRoute::from_proxy(Some("http://proxy.example:8080")).ytdlp_proxy_value(),
            Some("http://proxy.example:8080")
        );
        assert_eq!(
            NetworkRoute::from_proxy(Some("none"))
                .aria2_proxy_value()
                .unwrap()
                .as_deref(),
            Some("")
        );
        assert!(
            NetworkRoute::from_proxy(Some("socks5://proxy.example:1080"))
                .aria2_proxy_value()
                .is_err()
        );
        assert!(NetworkRoute::from_proxy(Some("http://[invalid"))
            .aria2_proxy_value()
            .is_err());
        assert!(NetworkRoute::from_proxy(Some("file:///tmp/proxy"))
            .aria2_proxy_value()
            .is_err());
        assert!(
            NetworkRoute::from_proxy(Some("socks5://proxy.example:1080"))
                .configure_reqwest(reqwest::Client::builder())
                .and_then(|builder| builder.build().map_err(|error| error.to_string()))
                .is_ok(),
            "reqwest-backed metadata must retain supported SOCKS routes"
        );
    }

    #[test]
    fn raw_hosts_reject_unbalanced_ipv6_brackets() {
        assert!(validate_host("[2001:db8::1").is_err());
        assert!(validate_host("2001:db8::1]").is_err());
        assert!(validate_host("[download.example]").is_err());
    }

    #[test]
    fn credentials_can_be_rejected_by_the_consumer_policy() {
        let url = Url::parse("https://user:pass@example.com/file").unwrap();
        assert_eq!(
            validate_url(
                &url,
                &["http", "https"],
                CredentialPolicy::Reject("credentials are not allowed")
            ),
            Err("credentials are not allowed".to_string())
        );
    }

    #[test]
    fn prop_aria2_proxy_value_rejects_socks_and_control_chars() {
        let mut seed: u64 = 0x517c_c1b7_2722_0a95;
        let mut next_u64 = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let bad_schemes = ["socks", "socks4", "socks4a", "socks5", "socks5h", "SOCKS5", "file", "javascript"];
        let good_schemes = ["http", "https", "ftp"];
        for i in 0..500 {
            let host = format!("proxy{}.example:{}", i % 17, 1080 + (i % 500));
            let bad = format!("{}://{host}", bad_schemes[(next_u64() as usize) % bad_schemes.len()]);
            assert!(
                NetworkRoute::from_proxy(Some(&bad)).aria2_proxy_value().is_err(),
                "must reject non-http/socks proxy {bad}"
            );
            let good_scheme = good_schemes[(next_u64() as usize) % good_schemes.len()];
            let crlf = format!("{good_scheme}://{host}/\r\nX-Injected: 1");
            assert!(
                NetworkRoute::from_proxy(Some(&crlf)).aria2_proxy_value().is_err(),
                "must reject control chars in {crlf:?}"
            );
            let valid = format!("{good_scheme}://{host}");
        assert_eq!(
            NetworkRoute::from_proxy(Some(&valid)).aria2_proxy_value().unwrap(),
            Some(valid)
        );
        }
    }

    #[test]
    fn matches_proxy_bypass_entries_cleanly() {
        let bypass = "localhost, 127.0.0.1, *.corp.internal, .local";
        assert!(host_matches_proxy_bypass("localhost", bypass));
        assert!(host_matches_proxy_bypass("127.0.0.1", bypass));
        assert!(host_matches_proxy_bypass("files.corp.internal", bypass));
        assert!(host_matches_proxy_bypass("corp.internal", bypass));
        assert!(host_matches_proxy_bypass("nas.local", bypass));
        assert!(!host_matches_proxy_bypass("notcorp.internal", bypass));
        assert!(!host_matches_proxy_bypass("example.com", bypass));
        assert!(host_matches_proxy_bypass("anything.example", "*"));
        assert_eq!(
            apply_proxy_bypass_for_url(
                Some("http://127.0.0.1:8080".to_string()),
                "https://files.corp.internal/archive.zip",
                bypass,
            ),
            Some("none".to_string())
        );
        assert_eq!(
            apply_proxy_bypass_for_url(
                Some("http://127.0.0.1:8080".to_string()),
                "https://example.com/archive.zip",
                bypass,
            ),
            Some("http://127.0.0.1:8080".to_string())
        );
        // System proxy (None / Inherited) must also honor proxy bypass rules.
        assert_eq!(
            apply_proxy_bypass_for_url(None, "https://files.corp.internal/archive.zip", bypass),
            Some("none".to_string())
        );
        assert_eq!(
            apply_proxy_bypass_for_url(None, "https://example.com/archive.zip", bypass),
            None
        );

        // IPv6 literals, CIDR blocks, <local>, port-scoped rules, and newline sanitization.
        let extended = "[::1], 192.168.0.0/16, fd00::/8, <local>, files.example:8443";
        assert!(url_matches_proxy_bypass("http://[::1]:8080/test", extended));
        assert!(url_matches_proxy_bypass("http://192.168.42.9/a.bin", extended));
        assert!(!url_matches_proxy_bypass("http://10.0.0.1/a.bin", extended));
        assert!(url_matches_proxy_bypass("http://[fd12::1]/a.bin", extended));
        assert!(url_matches_proxy_bypass("http://intranet/file.zip", extended));
        assert!(!url_matches_proxy_bypass("https://public.example/file.zip", extended));
        assert!(url_matches_proxy_bypass("https://files.example:8443/a.bin", extended));
        assert!(!url_matches_proxy_bypass("https://files.example:443/a.bin", extended));

        assert_eq!(
            sanitize_proxy_bypass("localhost\n127.0.0.1\t*.local"),
            "localhost, 127.0.0.1, *.local"
        );
        assert_eq!(
            aria2_no_proxy_value("localhost, *.corp.internal, [::1], 192.168.0.0/16, <local>, host:8080"),
            Some("localhost,.localhost,corp.internal,.corp.internal,::1,192.168.0.0/16".to_string())
        );

        // Explicit port 80 must be preserved (never rewritten to 8080).
        assert_eq!(extract_explicit_proxy_port("http://proxy.example:80"), Some(80));
        assert_eq!(extract_explicit_proxy_port("http://[::1]:80/path"), Some(80));
        assert_eq!(extract_explicit_proxy_port("http://proxy.example"), None);

        // Malformed IPv6 port syntax must NOT silently match all ports.
        assert!(!url_matches_proxy_bypass("http://[::1]:8080/a", "[::1]:99999"));
        assert!(!url_matches_proxy_bypass("http://[::1]:8080/a", "[::1]garbage"));

        // IPv4 addresses must NOT match dotted suffix bypass rules.
        assert!(!host_matches_proxy_bypass("10.192.168.1", "192.168.1"));
        assert!(!host_matches_proxy_bypass("10.192.168.1", ".192.168.1"));
        assert!(!host_matches_proxy_bypass("10.192.168.1", "*.192.168.1"));

        // Invalid CIDR prefixes are dropped and non-canonical IPv6 is canonicalized.
        assert_eq!(
            aria2_no_proxy_value("10.0.0.1/64, [0:0:0:0:0:0:0:1], 2001:db8::/129"),
            Some("::1".to_string())
        );
    }

    #[test]
    fn reqwest_rejects_unsupported_explicit_proxy_instead_of_silently_bypassing() {
        crate::ensure_reqwest_crypto_provider();
        let error = NetworkRoute::from_proxy(Some("ftp://alice:supersecret@proxy.example:21"))
            .configure_reqwest(reqwest::Client::builder())
            .expect("Proxy::all accepts syntactically valid URI before build_strict")
            .build()
            .expect_err("reqwest >= 0.13.6 must fail closed on unsupported explicit proxies");
        assert!(error.is_builder());
        let formatted = crate::format_reqwest_builder_error(&error);
        assert!(formatted.contains("invalid proxy setting"));
        assert!(!formatted.contains("supersecret"));
        // Inherited route with wildcard "*" bypass must also disable proxies cleanly.
        assert!(NetworkRoute::Inherited
            .configure_reqwest_with_bypass(reqwest::Client::builder(), "*")
            .and_then(|builder| builder.build().map_err(|e| e.to_string()))
            .is_ok());
    }

    #[tokio::test]
    async fn reqwest_no_proxy_and_read_timeout_handle_trailing_dots_and_reader_pauses() {
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::sync::Notify;

        crate::ensure_reqwest_crypto_provider();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let first_chunk_read = Arc::new(Notify::new());
        let second_chunk_sent = Arc::new(Notify::new());
        let server_first_read = Arc::clone(&first_chunk_read);
        let server_second_sent = Arc::clone(&second_chunk_sent);
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = socket.read(&mut req_buf).await;
            let body = b"hello world";
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            socket.write_all(&body[..5]).await.unwrap();
            socket.flush().await.unwrap();
            server_first_read.notified().await;
            socket.write_all(&body[5..]).await.unwrap();
            socket.flush().await.unwrap();
            server_second_sent.notify_one();
            socket.shutdown().await.unwrap();
        });

        // Unreachable proxy must be bypassed for IP literals when bypass is "*".
        let closed_proxy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_url = format!("http://127.0.0.1:{}", closed_proxy.local_addr().unwrap().port());
        drop(closed_proxy);

        let bypassed_ip_client = NetworkRoute::from_proxy(Some(&proxy_url))
            .configure_reqwest_with_bypass(
                reqwest::Client::builder().read_timeout(std::time::Duration::from_millis(80)),
                "*",
            )
            .unwrap()
            .build()
            .unwrap();
        let mut resp = bypassed_ip_client
            .get(format!("http://{addr}/chunked"))
            .send()
            .await
            .expect("wildcard bypass must route IP directly past dead proxy");
        let first = resp.chunk().await.unwrap().unwrap();
        assert_eq!(&first[..], b"hello");
        first_chunk_read.notify_one();
        second_chunk_sent.notified().await;
        // reqwest 0.13.6 excludes caller pauses between reads from read_timeout.
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        let mut collected = first.to_vec();
        while let Some(chunk) = resp.chunk().await.unwrap() {
            collected.extend_from_slice(&chunk);
        }
        assert_eq!(collected, b"hello world");

        // Also exercise hyper-util >= 0.1.23 NoProxy directly for trailing-dot
        // hostnames and IP wildcard matching.
        let matcher = hyper_util::client::proxy::matcher::Matcher::builder()
            .all(&proxy_url)
            .no("example.internal")
            .build_strict()
            .unwrap();
        assert!(matcher
            .intercept(&"https://example.internal./file".parse().unwrap())
            .is_none());
        let wildcard_matcher = hyper_util::client::proxy::matcher::Matcher::builder()
            .all(&proxy_url)
            .no("*")
            .build_strict()
            .unwrap();
        assert!(wildcard_matcher
            .intercept(&"http://127.0.0.1:8080/file".parse().unwrap())
            .is_none());

        let _ = server.await;
    }

    #[tokio::test]
    async fn reqwest_proxy_bypass_honors_port_scoped_and_local_rules_and_fails_closed_on_invalid_proxy() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        crate::ensure_reqwest_crypto_provider();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut req_buf = [0u8; 1024];
                let _ = socket.read(&mut req_buf).await;
                let response = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
                socket.write_all(response.as_bytes()).await.unwrap();
                socket.shutdown().await.unwrap();
            }
        });

        let closed_proxy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_url = format!("http://127.0.0.1:{}", closed_proxy.local_addr().unwrap().port());
        drop(closed_proxy);

        // Port-scoped bypass rule must bypass the dead proxy for the matching port
        // while keeping other ports routed through the proxy.
        let bypass_rule = format!("127.0.0.1:{}", addr.port());
        let client = NetworkRoute::from_proxy(Some(&proxy_url))
            .configure_reqwest_with_bypass(
                reqwest::Client::builder().timeout(std::time::Duration::from_secs(2)),
                &bypass_rule,
            )
            .unwrap()
            .build()
            .unwrap();
        let body = client
            .get(format!("http://{addr}/ok"))
            .send()
            .await
            .expect("matching host:port bypass rule must bypass dead proxy")
            .text()
            .await
            .unwrap();
        assert_eq!(body, "ok");

        let non_matching_port = if addr.port() == u16::MAX { addr.port() - 1 } else { addr.port() + 1 };
        let non_matching_err = client
            .get(format!("http://127.0.0.1:{non_matching_port}/blocked"))
            .send()
            .await
            .expect_err("non-matching port must still route through proxy");
        assert!(
            non_matching_err.proxy_url().is_some(),
            "non-bypassed port must fail at the configured proxy"
        );

        // Invalid explicit proxy scheme must still fail closed with redacted credentials
        // even when custom bypass matching is active (<local> / host:port).
        let invalid_err = NetworkRoute::from_proxy(Some(
            "ftp://alice:supersecret@proxy.example:21",
        ))
        .configure_reqwest_with_bypass(reqwest::Client::builder(), "<local>, 127.0.0.1:8080")
        .expect_err("unsupported explicit proxy must fail closed under custom bypass");
        assert!(invalid_err.contains("invalid proxy setting"));
        assert!(!invalid_err.contains("supersecret"));

        // Verify url_from_proxy_intercept preserves HTTP Basic and SOCKS credentials.
        let http_matcher = hyper_util::client::proxy::matcher::Matcher::builder()
            .all("http://alice:p%40ss@proxy.example:8080")
            .build_strict()
            .unwrap();
        let http_intercept = http_matcher
            .intercept(&"https://target.example/file".parse().unwrap())
            .unwrap();
        let reconstructed_http = url_from_proxy_intercept(&http_intercept).unwrap();
        assert_eq!(reconstructed_http.username(), "alice");
        assert_eq!(reconstructed_http.password(), Some("p%40ss"));

        let socks_matcher = hyper_util::client::proxy::matcher::Matcher::builder()
            .all("socks5h://bob:secret@proxy.example:1080")
            .build_strict()
            .unwrap();
        let socks_intercept = socks_matcher
            .intercept(&"https://target.example/file".parse().unwrap())
            .unwrap();
        let reconstructed_socks = url_from_proxy_intercept(&socks_intercept).unwrap();
        assert_eq!(reconstructed_socks.scheme(), "socks5h");
        assert_eq!(reconstructed_socks.username(), "bob");
        assert_eq!(reconstructed_socks.password(), Some("secret"));

        // Inherited route with non-wildcard bypass rule also constructs cleanly
        // and connects directly when bypassing a matching target.
        let inherited_client = NetworkRoute::Inherited
            .configure_reqwest_with_bypass(
                reqwest::Client::builder().timeout(std::time::Duration::from_secs(2)),
                &bypass_rule,
            )
            .unwrap()
            .build()
            .unwrap();
        let inherited_body = inherited_client
            .get(format!("http://{addr}/ok"))
            .send()
            .await
            .expect("inherited route with matching bypass rule must reach target")
            .text()
            .await
            .unwrap();
        assert_eq!(inherited_body, "ok");

        let _ = server.await;
    }
}
