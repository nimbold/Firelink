//! User-initiated handoff. Never manage the lifecycle or storage of an existing server.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{path::PathBuf, time::Duration};
use url::Url;

const MAX_SERVER_URL_LEN: usize = 2048;
const MAX_USERNAME_LEN: usize = 256;

pub(crate) fn endpoint(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.len() > MAX_SERVER_URL_LEN {
        return Err("Invalid NZBGet server address.".into());
    }
    let mut url = Url::parse(trimmed).map_err(|_| "Invalid NZBGet server address.")?;
    let local = matches!(url.host(),Some(url::Host::Ipv4(ip)) if ip.is_loopback())
        || matches!(url.host(),Some(url::Host::Ipv6(ip)) if ip.is_loopback())
        || url.host_str() == Some("localhost");
    if !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.port() == Some(0)
        || !(url.scheme() == "https" || (local && url.scheme() == "http"))
    {
        return Err("Use HTTPS for remote NZBGet servers, or HTTP on loopback. Enter credentials separately.".into());
    }
    let path = url.path().trim_end_matches('/');
    if !path.ends_with("/jsonrpc") {
        url.set_path(&format!("{path}/jsonrpc"));
    } else {
        url.set_path(&path.to_owned());
    }
    Ok(url)
}

pub(crate) fn validate_username(user: &str) -> Result<(), String> {
    if user.len() > MAX_USERNAME_LEN || user.contains(':') || user.chars().any(char::is_control) {
        return Err("Invalid NZBGet username.".into());
    }
    Ok(())
}

pub(super) async fn request(
    url: Url,
    user: &str,
    password: &str,
    job: Option<(String, Vec<u8>)>,
) -> Result<String, String> {
    validate_username(user)?;
    let sending = job.is_some();
    let (method, params) = match job {
        Some((name, data)) => (
            "append",
            json!([
                name,
                STANDARD.encode(data),
                "",
                0,
                false,
                false,
                "",
                0,
                "SCORE",
                false,
                []
            ]),
        ),
        None => ("version", json!([])),
    };
    crate::ensure_reqwest_crypto_provider();
    let client = reqwest::Client::builder()
        .no_proxy()
        .retry(reqwest::retry::never())
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(35))
        .build()
        .map_err(|_| "Unable to initialize NZBGet client.")?;
    let mut req = client
        .post(url)
        .json(&json!({"method":method,"params":params,"id":1}));
    if !user.is_empty() || !password.is_empty() {
        req = req.basic_auth(user, Some(password));
    }
    let uncertain = if sending {
        "NZBGet acceptance is unknown. Check the server queue before retrying."
    } else {
        "Could not contact the NZBGet server."
    };
    let mut response = req.send().await.map_err(|_| uncertain)?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        return Err("NZBGet authentication failed.".into());
    }
    if !response.status().is_success() {
        return Err(uncertain.into());
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| uncertain)? {
        if data.len() + chunk.len() > 65536 {
            return Err(uncertain.into());
        }
        data.extend_from_slice(&chunk);
    }
    let reply: Value = serde_json::from_slice(&data).map_err(|_| uncertain)?;
    if reply["id"] != 1 {
        return Err(uncertain.into());
    }
    if !reply["error"].is_null() {
        return Err("NZBGet rejected the request.".into());
    }
    if sending {
        reply["result"]
            .as_i64()
            .filter(|n| *n > 0)
            .map(|n| n.to_string())
            .ok_or_else(|| uncertain.into())
    } else {
        reply["result"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 64 && !s.chars().any(char::is_control))
            .map(str::to_owned)
            .ok_or_else(|| "Invalid NZBGet version response.".into())
    }
}

#[tauri::command]
pub(crate) async fn external_nzbget(
    caller: tauri::WebviewWindow,
    app: tauri::AppHandle,
    server: String,
    username: String,
    password: Option<String>,
    path: Option<PathBuf>,
) -> Result<String, String> {
    crate::properties_window::ensure_main_window(&caller)?;
    let server = server.trim();
    let username = username.trim();
    let url = endpoint(server)?;
    validate_username(username)?;
    let password = match password {
        Some(value) => value,
        None => crate::usenet::resolve_remote_password(&app, server, username).await?,
    };
    let job = if let Some(path) = path {
        let name = crate::usenet::descriptor_name(&path)?;
        let bytes = tokio::task::spawn_blocking(move || crate::usenet::read_descriptor(&path))
            .await
            .map_err(|e| e.to_string())??;
        Some((format!("{name}.nzb"), bytes))
    } else {
        None
    };
    request(url, username, &password, job).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_external_server_and_preserves_reverse_proxy_prefix() {
        for raw in [
            "http://example.com",
            "https://user:pass@example.com",
            "file:///tmp/nzb",
            "https://host/?token=x",
            "http://localhost.example",
        ] {
            assert!(endpoint(raw).is_err());
        }
        assert_eq!(
            endpoint("https://example.com/nzb/").unwrap().as_str(),
            "https://example.com/nzb/jsonrpc"
        );
        assert_eq!(
            endpoint("http://[::1]:6789/jsonrpc").unwrap().as_str(),
            "http://[::1]:6789/jsonrpc"
        );
        assert!(validate_username("").is_ok());
        assert!(validate_username("nzbget").is_ok());
        assert!(validate_username("user:pass").is_err());
        assert!(validate_username("user\nname").is_err());
        assert!(validate_username(&"a".repeat(MAX_USERNAME_LEN + 1)).is_err());
        assert!(endpoint(&format!("https://example.com/{}", "a".repeat(MAX_SERVER_URL_LEN))).is_err());
    }
    #[tokio::test]
    async fn handoff_rejects_mismatched_replies_and_does_not_follow_redirects() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for status in ["200 OK", "307 Temporary Redirect"] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = endpoint(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0; 2048];
                assert!(socket.read(&mut buf).await.unwrap() > 0);
                let reply = format!("HTTP/1.1 {status}\r\nLocation: /other\r\nConnection: close\r\n\r\n{{\"id\":2,\"result\":42}}");
                socket.write_all(reply.as_bytes()).await.unwrap();
                drop(socket);
                assert!(
                    tokio::time::timeout(Duration::from_millis(150), listener.accept())
                        .await
                        .is_err()
                );
            });
            let error = request(url, "user", "pass", Some(("file.nzb".into(), vec![1])))
                .await
                .unwrap_err();
            assert!(error.contains("Check the server queue"));
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn handoff_appends_once_unpaused_and_never_controls_server() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = endpoint(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut data = Vec::new();
            loop {
                assert_ne!(socket.read_buf(&mut data).await.unwrap(), 0);
                if let Some(pos) = data.windows(4).position(|s| s == b"\r\n\r\n") {
                    if let Ok(body) = serde_json::from_slice::<Value>(&data[pos + 4..]) {
                        assert_eq!(body["method"], "append");
                        assert_eq!(body["params"][5], false);
                        assert_eq!(body["params"][1], STANDARD.encode("data"));
                        break;
                    }
                }
            }
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"id\":1,\"result\":42}")
                .await
                .unwrap();
        });
        assert_eq!(
            request(
                url,
                "user",
                "pass",
                Some(("file.nzb".into(), b"data".to_vec()))
            )
            .await
            .unwrap(),
            "42"
        );
        server.await.unwrap();
    }
}
