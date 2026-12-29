//! A loopback CONNECT endpoint for aria2, which accepts HTTP proxies only.
use std::{
    collections::HashMap,
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use hyper_util::client::legacy::connect::{HttpConnector, proxy::SocksV5};
use percent_encoding::percent_decode_str;
use reqwest::{Url, header::PROXY_AUTHORIZATION};
use serde_json::{Map, Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, copy_bidirectional},
    net::{TcpListener, TcpStream, lookup_host},
    sync::Mutex,
    task::{JoinHandle, JoinSet},
    time::timeout,
};
use tower_service::Service;
use uuid::Uuid;

use crate::network::{is_blocked_network_address, validate_host};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
// RFC 8305 Section 5 recommended Connection Attempt Delay for Happy Eyeballs v2.
const CONNECTION_ATTEMPT_DELAY: Duration = Duration::from_millis(250);
const MAX_HEADERS: usize = 8192;
const MAX_CONNECTIONS: usize = 512;
// Keep tokens valid for the lifetime of paused daemon jobs. Reusing the same
// configured endpoint reuses its token, including across daemon restarts.
const MAX_ROUTES: usize = 128;
type Routes = Arc<Mutex<HashMap<String, Arc<SocksRoute>>>>;

pub(crate) struct SocksRoute {
    endpoint: http::Uri,
    authentication: Option<(String, String)>,
    local_dns: bool,
}

impl SocksRoute {
    pub(crate) fn parse(raw: Option<&str>) -> Result<Option<Self>, String> {
        let Some(raw) = raw.map(str::trim) else {
            return Ok(None);
        };
        let Some((scheme, _)) = raw.split_once(':') else {
            return Ok(None);
        };
        if !scheme.eq_ignore_ascii_case("socks5") && !scheme.eq_ignore_ascii_case("socks5h") {
            return Ok(None);
        }
        let invalid = || "Invalid SOCKS5 proxy URL".to_string();
        if raw.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
            return Err(invalid());
        }
        let url = Url::parse(raw).map_err(|_| invalid())?;
        let host = url
            .host_str()
            .filter(|host| !host.is_empty())
            .ok_or_else(invalid)?;
        let port = url.port().unwrap_or(1080);
        if port == 0
            || !matches!(url.path(), "" | "/")
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(invalid());
        }
        let endpoint = format!("http://{host}:{port}")
            .parse()
            .map_err(|_| invalid())?;
        let authentication = if !url.username().is_empty() || url.password().is_some() {
            let decode = |value| {
                percent_decode_str(value)
                    .decode_utf8()
                    .ok()
                    .filter(|value| value.len() <= 255 && !value.chars().any(char::is_control))
                    .map(|value| value.into_owned())
                    .ok_or_else(invalid)
            };
            Some((
                decode(url.username())?,
                decode(url.password().unwrap_or_default())?,
            ))
        } else {
            None
        };
        Ok(Some(Self {
            endpoint,
            authentication,
            local_dns: url.scheme() == "socks5",
        }))
    }

    async fn connect(&self, destination: http::uri::Authority) -> Result<TcpStream, ()> {
        let port = destination.port_u16().filter(|port| *port != 0).ok_or(())?;
        let host = destination.host();
        validate_host(host).map_err(|_| ())?;
        let mut http_connector = HttpConnector::new();
        http_connector.set_connection_attempt_delay(Some(CONNECTION_ATTEMPT_DELAY));
        http_connector.set_connect_timeout(Some(HANDSHAKE_TIMEOUT));
        let mut connector = SocksV5::new(self.endpoint.clone(), http_connector);
        if let Some((user, password)) = &self.authentication {
            connector = connector.with_auth(user.clone(), password.clone());
        }
        if !self.local_dns
            || host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_ok()
        {
            let uri = http::Uri::builder()
                .authority(destination)
                .build()
                .map_err(|_| ())?;
            return connector
                .call(uri)
                .await
                .map(|io| io.into_inner())
                .map_err(|_| ());
        }

        // Resolve asynchronously, then tunnel to the exact public IP checked
        // here. A second resolver lookup could change the selected address.
        for ip in lookup_host((host, port)).await.map_err(|_| ())? {
            if is_blocked_network_address(ip.ip()) {
                continue;
            }
            let uri = ip
                .to_string()
                .parse::<http::uri::Authority>()
                .map_err(|_| ())?;
            let uri = http::Uri::builder()
                .authority(uri)
                .build()
                .map_err(|_| ())?;
            if let Ok(io) = connector.call(uri).await {
                return Ok(io.into_inner());
            }
        }
        Err(())
    }
}

pub(crate) struct Aria2SocksBridge {
    address: SocketAddr,
    routes: Routes,
    listener: JoinHandle<()>,
}

impl Aria2SocksBridge {
    pub(crate) async fn start() -> Result<Self, String> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|error| format!("Could not start the local SOCKS5 bridge: {error}"))?;
        let address = listener.local_addr().map_err(|error| error.to_string())?;
        let routes = Routes::default();
        let listener = tokio::spawn(serve(listener, routes.clone()));
        Ok(Self {
            address,
            routes,
            listener,
        })
    }

    pub(crate) async fn apply(
        &self,
        options: &mut Map<String, Value>,
        route: SocksRoute,
    ) -> Result<(), String> {
        let mut routes = self.routes.lock().await;
        let token = if let Some((token, _)) = routes.iter().find(|(_, existing)| {
            existing.endpoint == route.endpoint
                && existing.authentication == route.authentication
                && existing.local_dns == route.local_dns
        }) {
            token.clone()
        } else {
            if routes.len() >= MAX_ROUTES {
                return Err("Too many SOCKS5 configurations in this session. Restart Firelink to use another proxy.".into());
            }
            let token = Uuid::new_v4().simple().to_string();
            routes.insert(token.clone(), Arc::new(route));
            token
        };
        let endpoint = format!("http://{}", self.address);
        options.insert("proxy-method".into(), json!("tunnel"));
        // Preserve any Firelink proxy-bypass `no-proxy` list already applied
        // to this transfer; only clear inherited env defaults when none is set.
        options.entry("no-proxy".to_string()).or_insert_with(|| json!(""));
        // Override protocol-specific defaults from aria2's environment.
        for protocol in ["http", "https", "ftp"] {
            options.insert(format!("{protocol}-proxy"), json!(endpoint));
            options.insert(format!("{protocol}-proxy-user"), json!("firelink"));
            // Route any redirect to FTP to the bridge as well, with credentials
            // the bridge will reject so that it cannot fall back to direct.
            let password = if protocol == "ftp" { "" } else { &token };
            options.insert(format!("{protocol}-proxy-passwd"), json!(password));
        }
        Ok(())
    }
}

impl Drop for Aria2SocksBridge {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

async fn serve(listener: TcpListener, routes: Routes) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            _ = connections.join_next(), if !connections.is_empty() => {}
            accepted = listener.accept(), if connections.len() < MAX_CONNECTIONS => match accepted {
                Ok((stream, _)) => { connections.spawn(tunnel(stream, routes.clone())); }
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
    }
}

async fn tunnel(mut stream: TcpStream, routes: Routes) {
    let Ok(Ok((destination, token))) = timeout(HANDSHAKE_TIMEOUT, read_connect(&mut stream)).await
    else {
        let _ = stream
            .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
            .await;
        return;
    };
    let route = routes.lock().await.get(&token).cloned();
    let Some(route) = route else {
        let _ = stream
            .write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n")
            .await;
        return;
    };
    let Ok(Ok(mut upstream)) = timeout(HANDSHAKE_TIMEOUT, route.connect(destination)).await else {
        let _ = stream
            .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
            .await;
        return;
    };
    if stream
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await
        .is_ok()
    {
        let _ = copy_bidirectional(&mut stream, &mut upstream).await;
    }
}

async fn read_connect(stream: &mut TcpStream) -> Result<(http::uri::Authority, String), ()> {
    let mut buffer = Vec::with_capacity(1024);
    let mut chunk = [0; 1024];
    while buffer.len() < MAX_HEADERS {
        let length = stream.read(&mut chunk).await.map_err(|_| ())?;
        if length == 0 || buffer.len() + length > MAX_HEADERS {
            return Err(());
        }
        buffer.extend_from_slice(&chunk[..length]);
        if !buffer.ends_with(b"\r\n\r\n") {
            continue;
        }
        let mut headers = [httparse::EMPTY_HEADER; 32];
        let mut request = httparse::Request::new(&mut headers);
        if request.parse(&buffer).map_err(|_| ())? != httparse::Status::Complete(buffer.len())
            || request.method != Some("CONNECT")
        {
            return Err(());
        }
        let authority: http::uri::Authority = request.path.ok_or(())?.parse().map_err(|_| ())?;
        if authority.as_str().contains('@') || authority.port_u16().is_none() {
            return Err(());
        }
        let mut auth = request.headers.iter().filter(|header| {
            header
                .name
                .eq_ignore_ascii_case(PROXY_AUTHORIZATION.as_str())
        });
        let value = auth
            .next()
            .ok_or(())?
            .value
            .strip_prefix(b"Basic ")
            .ok_or(())?;
        if auth.next().is_some() {
            return Err(());
        }
        let decoded = STANDARD.decode(value).map_err(|_| ())?;
        let token =
            std::str::from_utf8(decoded.strip_prefix(b"firelink:").ok_or(())?).map_err(|_| ())?;
        return Ok((authority, token.to_string()));
    }
    Err(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_socks_routes_without_accepting_invalid_endpoints() {
        let route = SocksRoute::parse(Some("socks5h://u:p%40ss@[::1]:9050"))
            .unwrap()
            .unwrap();
        assert_eq!(
            route.endpoint,
            "http://[::1]:9050".parse::<http::Uri>().unwrap()
        );
        assert_eq!(route.authentication, Some(("u".into(), "p@ss".into())));
        assert!(!route.local_dns);
        assert!(
            SocksRoute::parse(Some("socks5://127.0.0.1"))
                .unwrap()
                .unwrap()
                .local_dns
        );
        assert!(
            SocksRoute::parse(Some("http://127.0.0.1"))
                .unwrap()
                .is_none()
        );
        for url in [
            "socks5://",
            "socks5://proxy:0",
            "socks5h://proxy/path",
            "socks5://u:%00@proxy",
        ] {
            assert!(SocksRoute::parse(Some(url)).is_err(), "{url}");
        }
        // RFC 1929 (and hyper-util >= 0.1.23) restricts SOCKS5 username and
        // password fields to 255 bytes each.
        let max_len = "a".repeat(255);
        let over_len = "a".repeat(256);
        assert!(SocksRoute::parse(Some(&format!("socks5://{max_len}:{max_len}@127.0.0.1:1080"))).unwrap().is_some());
        assert!(SocksRoute::parse(Some(&format!("socks5://{over_len}:ok@127.0.0.1:1080"))).is_err());
        assert!(SocksRoute::parse(Some(&format!("socks5://ok:{over_len}@127.0.0.1:1080"))).is_err());
    }

    async fn connect_response(bridge: &Aria2SocksBridge, destination: &str, token: &str) -> String {
        let mut stream = TcpStream::connect(bridge.address).await.unwrap();
        let auth = STANDARD.encode(format!("firelink:{token}"));
        stream
            .write_all(
                format!(
                    "CONNECT {destination} HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        response
    }

    #[tokio::test]
    async fn rejects_wrong_credentials_and_blocks_local_targets_before_contacting_proxy() {
        let upstream = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let bridge = Aria2SocksBridge::start().await.unwrap();
        let mut options = Map::new();
        let raw = format!("socks5h://{}", upstream.local_addr().unwrap());
        bridge
            .apply(
                &mut options,
                SocksRoute::parse(Some(&raw)).unwrap().unwrap(),
            )
            .await
            .unwrap();
        let token = options["http-proxy-passwd"].as_str().unwrap();
        assert!(
            connect_response(&bridge, "example.test:80", "invalid")
                .await
                .starts_with("HTTP/1.1 407 ")
        );
        assert!(
            connect_response(&bridge, "127.0.0.1:80", token)
                .await
                .starts_with("HTTP/1.1 502 ")
        );
        assert!(
            timeout(Duration::from_millis(50), upstream.accept())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    #[ignore = "requires openssl and the native aria2 binary in FIRELINK_TEST_ARIA2"]
    async fn bundled_aria2_downloads_https_through_an_unauthenticated_proxy() {
        use rustls::pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject};
        use std::io::{Read, Write};

        let binary = std::env::var_os("FIRELINK_TEST_ARIA2").expect("path to the bundled aria2");
        let output = tempfile::tempdir().unwrap();
        let key_path = output.path().join("key.pem");
        let cert_path = output.path().join("cert.pem");
        let generated = tokio::process::Command::new("openssl")
            .args([
                "req",
                "-x509",
                "-nodes",
                "-newkey",
                "rsa:2048",
                "-days",
                "1",
                "-subj",
                "/CN=8.8.8.8",
                "-keyout",
            ])
            .arg(&key_path)
            .arg("-out")
            .arg(&cert_path)
            .output()
            .await
            .unwrap();
        assert!(
            generated.status.success(),
            "{}",
            String::from_utf8_lossy(&generated.stderr)
        );
        let config = rustls::ServerConfig::builder_with_provider(
            rustls::crypto::aws_lc_rs::default_provider().into(),
        )
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from_pem_file(cert_path).unwrap()],
            PrivateKeyDer::from_pem_file(key_path).unwrap(),
        )
        .unwrap();

        let upstream = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let bridge = Aria2SocksBridge::start().await.unwrap();
        let mut options = Map::new();
        let raw = format!("socks5://{}", upstream.local_addr().unwrap());
        bridge
            .apply(
                &mut options,
                SocksRoute::parse(Some(&raw)).unwrap().unwrap(),
            )
            .await
            .unwrap();
        let mut aria2 = aria2_fixture_command(&binary, output.path(), &options);
        // The fixture uses an ephemeral self-signed certificate. Production
        // aria2 continues to validate certificates against the download host.
        aria2
            .arg("--check-certificate=false")
            .arg("https://8.8.8.8/data.txt");

        let fixture = async {
            let (mut stream, _) = upstream.accept().await.unwrap();
            let mut greeting = [0; 3];
            stream.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [5, 1, 0]);
            stream.write_all(&[5, 0]).await.unwrap();
            let mut request = [0; 10];
            stream.read_exact(&mut request).await.unwrap();
            assert_eq!(request, [5, 1, 0, 1, 8, 8, 8, 8, 1, 187]);
            stream
                .write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
            let socket = stream.into_std().unwrap();
            tokio::task::spawn_blocking(move || {
                socket.set_nonblocking(false).unwrap();
                socket.set_read_timeout(Some(HANDSHAKE_TIMEOUT)).unwrap();
                socket.set_write_timeout(Some(HANDSHAKE_TIMEOUT)).unwrap();
                let connection = rustls::ServerConnection::new(Arc::new(config)).unwrap();
                let mut tls = rustls::StreamOwned::new(connection, socket);
                let mut headers = Vec::new();
                while !headers.ends_with(b"\r\n\r\n") && headers.len() < MAX_HEADERS {
                    let mut byte = [0];
                    tls.read_exact(&mut byte).unwrap();
                    headers.extend_from_slice(&byte);
                }
                let request = std::str::from_utf8(&headers).unwrap();
                assert!(
                    request.starts_with("GET /data.txt HTTP/1.1\r\n"),
                    "{request}"
                );
                assert!(!request.to_ascii_lowercase().contains("proxy-authorization"));
                tls.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nFirelink",
                )
                .unwrap();
                tls.flush().unwrap();
            })
            .await
            .unwrap();
        };
        let ((), result) = timeout(Duration::from_secs(12), async {
            tokio::join!(fixture, aria2.output())
        })
        .await
        .expect("aria2 and the TLS fixture completed");
        let result = result.unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stdout)
        );
        assert_eq!(
            tokio::fs::read(output.path().join("data.txt"))
                .await
                .unwrap(),
            b"Firelink"
        );

        // The same route must fail closed when its upstream disappears.
        drop(upstream);
        let failed = aria2_fixture_command(&binary, output.path(), &options)
            .arg("--out=unreachable.txt")
            .arg("https://8.8.8.8/unreachable.txt")
            .output()
            .await
            .unwrap();
        assert!(!failed.status.success());
        assert!(!output.path().join("unreachable.txt").exists());
    }

    fn aria2_fixture_command(
        binary: &std::ffi::OsStr,
        directory: &std::path::Path,
        options: &Map<String, Value>,
    ) -> tokio::process::Command {
        let mut aria2 = tokio::process::Command::new(binary);
        aria2
            .kill_on_drop(true)
            .env("no_proxy", "*")
            .args([
                "--no-conf",
                "--async-dns=true",
                "--dns-resolver=native-async",
                "--network-target-policy=firelink-v1",
                "--max-tries=1",
                "--timeout=3",
                "--connect-timeout=3",
                "--out=data.txt",
                "--file-allocation=none",
                "--console-log-level=error",
            ])
            .arg(format!("--dir={}", directory.display()));
        for (key, value) in options {
            aria2.arg(format!("--{key}={}", value.as_str().unwrap()));
        }
        aria2
    }

    #[tokio::test]
    #[ignore = "requires the native aria2 binary in FIRELINK_TEST_ARIA2"]
    async fn bundled_aria2_downloads_through_an_authenticated_remote_dns_proxy() {
        let binary = std::env::var_os("FIRELINK_TEST_ARIA2").expect("path to the bundled aria2");
        let upstream = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let bridge = Aria2SocksBridge::start().await.unwrap();
        let mut options = Map::new();
        let raw = format!(
            "socks5h://alice:correct%21@{}",
            upstream.local_addr().unwrap()
        );
        bridge
            .apply(
                &mut options,
                SocksRoute::parse(Some(&raw)).unwrap().unwrap(),
            )
            .await
            .unwrap();

        let fixture = async {
            let (mut stream, _) = upstream.accept().await.unwrap();
            let mut greeting = [0; 3];
            stream.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [5, 1, 2]);
            stream.write_all(&[5, 2]).await.unwrap();
            let mut credentials = [0; 16];
            stream.read_exact(&mut credentials).await.unwrap();
            assert_eq!(&credentials, b"\x01\x05alice\x08correct!");
            stream.write_all(&[1, 0]).await.unwrap();
            let mut request = [0; 19];
            stream.read_exact(&mut request).await.unwrap();
            assert_eq!(&request, b"\x05\x01\x00\x03\x0cexample.test\x00\x50");
            stream
                .write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
            let mut headers = Vec::new();
            while !headers.ends_with(b"\r\n\r\n") && headers.len() < 8192 {
                headers.push(stream.read_u8().await.unwrap());
            }
            let request = std::str::from_utf8(&headers).unwrap();
            assert!(
                request.starts_with("GET /data.txt HTTP/1.1\r\n"),
                "{request}"
            );
            assert!(!request.to_ascii_lowercase().contains("proxy-authorization"));
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nFirelink",
                )
                .await
                .unwrap();
        };

        let output = tempfile::tempdir().unwrap();
        let mut aria2 = aria2_fixture_command(&binary, output.path(), &options);
        aria2.arg("http://example.test/data.txt");
        let ((), result) = timeout(Duration::from_secs(12), async {
            tokio::join!(fixture, aria2.output())
        })
        .await
        .expect("aria2 and the SOCKS5 handshake completed");
        let result = result.unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stdout)
        );
        assert_eq!(
            tokio::fs::read(output.path().join("data.txt"))
                .await
                .unwrap(),
            b"Firelink"
        );
    }
}
