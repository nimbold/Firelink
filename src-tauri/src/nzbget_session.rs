//! Process and JSON-RPC boundary for a private Firelink NZBGet queue.
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::Client;
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::{
    io::Write,
    net::{Ipv4Addr, TcpListener},
    path::Path,
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::process::{Child, Command};
use uuid::Uuid;

const START_TIMEOUT: Duration = Duration::from_secs(8);
const RPC_TIMEOUT: Duration = Duration::from_secs(3);
pub(crate) const MAX_NZB_BYTES: usize = 16 * 1024 * 1024;

pub(crate) struct Provider<'a> {
    pub host: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub password: &'a str,
    pub connections: u8,
}

impl Provider<'_> {
    pub(crate) fn validate(&self) -> Result<(), String> {
        let host_valid = self.host.parse::<std::net::IpAddr>().is_ok()
            || (self.host.contains('.')
                && self.host.split('.').all(|label| {
                    !label.is_empty()
                        && label.len() <= 63
                        && !label.starts_with('-')
                        && !label.ends_with('-')
                        && label
                            .bytes()
                            .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-')
                }));
        if !host_valid || self.port == 0 || !(1..=32).contains(&self.connections) {
            return Err(
                "Enter a valid Usenet server, TLS port, and connection count (1–32).".into(),
            );
        }
        validate_config_value(self.username)?;
        validate_config_value(self.password)?;
        Ok(())
    }
}

pub(crate) struct Session {
    process: Child,
    client: Client,
    endpoint: String,
    token: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(crate) struct QueueEntry {
    #[serde(rename = "NZBID")]
    pub id: i32,
    pub dupe_key: String,
    #[cfg(test)]
    #[serde(rename = "NZBName")]
    pub nzb_name: String,
    pub status: String,
    pub file_size_hi: u32,
    pub file_size_lo: u32,
    pub remaining_size_hi: u32,
    pub remaining_size_lo: u32,
    #[serde(default, rename = "PostStageProgress")]
    pub stage_progress: u32,
}

impl QueueEntry {
    pub(crate) fn bytes(&self) -> (u64, u64) {
        let total = join_words(self.file_size_hi, self.file_size_lo);
        let remaining = join_words(self.remaining_size_hi, self.remaining_size_lo);
        (total.saturating_sub(remaining), total)
    }
}

fn join_words(high: u32, low: u32) -> u64 {
    (u64::from(high) << 32) | u64::from(low)
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub(crate) struct HistoryEntry {
    #[serde(rename = "NZBID")]
    pub id: i32,
    pub dupe_key: String,
    pub status: String,
}

fn validate_config_value(value: &str) -> Result<(), String> {
    if value.chars().any(char::is_control) || value.contains("${") || value.trim() != value {
        return Err("An NZBGet setting contains unsupported whitespace or variable syntax.".into());
    }
    Ok(())
}

fn write_configuration(
    config: &mut std::fs::File,
    engine_dir: &Path,
    state_dir: &Path,
    provider: &Provider<'_>,
    port: u16,
    token: &str,
) -> Result<(), String> {
    provider.validate()?;
    let main_dir = state_dir.to_str().ok_or("Invalid NZBGet state path.")?;
    let ca_path = engine_dir.join("cacert.pem");
    let cert_store = ca_path.to_str().ok_or("Invalid NZBGet certificate path.")?;
    validate_config_value(main_dir)?;
    validate_config_value(cert_store)?;
    let lines = [
        ("MainDir", main_dir),
        ("DestDir", "${MainDir}/complete"),
        ("InterDir", "${MainDir}/incomplete"),
        ("QueueDir", "${MainDir}/queue"),
        ("TempDir", "${MainDir}/temp"),
        ("WebDir", ""),
        ("ScriptDir", ""),
        ("Extensions", ""),
        ("NzbDir", "${MainDir}/incoming"),
        ("NzbDirInterval", "0"),
        ("NzbDirArchiveScan", "no"),
        ("UMask", "077"),
        ("LockFile", "${MainDir}/process.lock"),
        ("OutputMode", "loggable"),
        ("WriteLog", "none"),
        ("ControlIP", "127.0.0.1"),
        ("ControlUsername", "firelink"),
        ("ControlPassword", token),
        ("FormAuth", "no"),
        ("CertStore", cert_store),
        ("Server1.Host", provider.host),
        ("Server1.Username", provider.username),
        ("Server1.Password", provider.password),
        ("Server1.Encryption", "yes"),
        ("Server1.CertVerification", "strict"),
        (
            "UnrarCmd",
            if cfg!(windows) { "unrar.exe" } else { "unrar" },
        ),
        ("SevenZipCmd", if cfg!(windows) { "7za.exe" } else { "7za" }),
    ];
    for (name, value) in lines {
        writeln!(config, "{name}={value}").map_err(|error| error.to_string())?;
    }
    writeln!(
        config,
        "ControlPort={port}\nServer1.Port={}\nServer1.Connections={}",
        provider.port, provider.connections
    )
    .map_err(|error| error.to_string())
}

impl Session {
    /// Only start this after Firelink admits a Usenet task to a queue slot.
    pub(crate) async fn spawn(
        engine_dir: &Path,
        state_dir: &Path,
        provider: &Provider<'_>,
    ) -> Result<Self, String> {
        std::fs::create_dir_all(state_dir).map_err(|error| error.to_string())?;
        if crate::path_has_symlink_component(state_dir) {
            return Err("The NZBGet job path contains a symbolic link.".into());
        }
        for name in [
            "complete",
            "incomplete",
            "queue",
            "temp",
            "incoming",
            "process.lock",
        ] {
            if crate::path_has_symlink_component(&state_dir.join(name)) {
                return Err("A private NZBGet path contains a symbolic link.".into());
            }
        }
        let client = Client::builder()
            .no_proxy()
            .retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none())
            .timeout(RPC_TIMEOUT)
            .build()
            .map_err(|_| "Unable to create the NZBGet RPC client.")?;
        let reserved =
            TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|error| error.to_string())?;
        let port = reserved
            .local_addr()
            .map_err(|error| error.to_string())?
            .port();
        let token = Uuid::new_v4().simple().to_string();
        let mut config = tempfile::Builder::new()
            .prefix(".nzbget-")
            .suffix(".conf")
            .tempfile_in(state_dir)
            .map_err(|error| error.to_string())?;
        write_configuration(
            config.as_file_mut(),
            engine_dir,
            state_dir,
            provider,
            port,
            &token,
        )?;
        config
            .as_file_mut()
            .flush()
            .map_err(|error| error.to_string())?;
        let binary = engine_dir.join(format!("nzbget{}", crate::platform::executable_suffix()));
        let mut command = Command::new(binary);
        command
            .arg("-c")
            .arg(config.path())
            .arg("-s")
            // Hold restored downloads until the owning job has been validated.
            .arg("-P")
            .current_dir(engine_dir)
            .env("PATH", engine_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        drop(reserved);
        let process = command
            .spawn()
            .map_err(|error| format!("NZBGet could not start: {error}"))?;
        let mut session = Self {
            process,
            client,
            endpoint: format!("http://127.0.0.1:{port}/jsonrpc"),
            token,
        };
        let deadline = Instant::now() + START_TIMEOUT;
        while Instant::now() < deadline {
            if session
                .process
                .try_wait()
                .map_err(|error| error.to_string())?
                .is_some()
            {
                return Err("NZBGet stopped during initialization.".into());
            }
            if session.rpc::<String>("version", json!([])).await.is_ok() {
                // NZBGet has loaded its config. Eliminate its temporary
                // plaintext credential file before this session is exposed.
                config.close().map_err(|error| error.to_string())?;
                return Ok(session);
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
        Err("NZBGet did not become ready.".into())
    }

    async fn rpc<T: DeserializeOwned>(&self, method: &str, params: Value) -> Result<T, String> {
        #[derive(Deserialize)]
        struct Reply {
            result: Option<Value>,
        }
        let reply = self
            .client
            .post(&self.endpoint)
            .basic_auth("firelink", Some(&self.token))
            .json(&json!({ "method": method, "params": params, "id": 1 }))
            .send()
            .await
            .map_err(|_| format!("NZBGet did not respond to {method}."))?
            .error_for_status()
            .map_err(|_| format!("NZBGet rejected {method}."))?
            .json::<Reply>()
            .await
            .map_err(|_| format!("NZBGet returned an invalid {method} reply."))?;
        serde_json::from_value(
            reply
                .result
                .ok_or_else(|| format!("NZBGet rejected {method}."))?,
        )
        .map_err(|_| format!("NZBGet returned an invalid {method} result."))
    }

    pub(crate) async fn append(&self, name: &str, nzb: &[u8], key: &str) -> Result<i32, String> {
        if nzb.is_empty() || nzb.len() > MAX_NZB_BYTES {
            return Err("Choose an NZB descriptor between 1 byte and 16 MiB.".into());
        }
        let id: i32 = self
            .rpc(
                "append",
                json!([
                    name,
                    STANDARD.encode(nzb),
                    "",
                    0,
                    false,
                    true,
                    key,
                    0,
                    "SCORE",
                    false,
                    []
                ]),
            )
            .await?;
        if id <= 0 {
            return Err("NZBGet could not import the NZB descriptor.".into());
        }
        Ok(id)
    }

    pub(crate) async fn queue(&self) -> Result<Vec<QueueEntry>, String> {
        self.rpc("listgroups", json!([0])).await
    }

    pub(crate) async fn history(&self) -> Result<Vec<HistoryEntry>, String> {
        self.rpc("history", json!([false])).await
    }

    pub(crate) async fn resume(&self, id: i32) -> Result<(), String> {
        if self
            .rpc::<bool>("editqueue", json!(["GroupResume", "", [id]]))
            .await?
            && self.rpc::<bool>("resumedownload", json!([])).await?
        {
            Ok(())
        } else {
            Err("NZBGet did not resume the queue.".into())
        }
    }

    pub(crate) async fn stop(mut self) -> Result<(), String> {
        let _ = self.rpc::<bool>("shutdown", json!([])).await;
        match tokio::time::timeout(RPC_TIMEOUT, self.process.wait()).await {
            Ok(Ok(status)) if status.success() => Ok(()),
            _ => {
                let _ = self.process.kill().await;
                Err("NZBGet could not save its queue cleanly.".into())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_configuration_rejects_nzbget_variable_injection() {
        let provider = Provider {
            host: "news.example.com",
            port: 563,
            username: "test",
            password: "${ControlPassword}",
            connections: 8,
        };
        assert!(provider.validate().is_err());
        assert_eq!(join_words(1, 1024), 4_294_968_320);
    }

    #[tokio::test]
    #[ignore = "requires an extracted native NZBGet payload in FIRELINK_TEST_NZBGET_NATIVE"]
    async fn controls_local_nzbget_and_recovers_a_paused_job() {
        let engine =
            std::path::PathBuf::from(std::env::var_os("FIRELINK_TEST_NZBGET_NATIVE").unwrap());
        let state = tempfile::tempdir().unwrap();
        let dir = state.path().canonicalize().unwrap();
        let provider = Provider {
            host: "127.0.0.1",
            port: 563,
            username: "",
            password: "",
            connections: 1,
        };
        let session = Session::spawn(&engine, &dir, &provider).await.unwrap();
        let nzb = br#"<?xml version="1.0" encoding="UTF-8"?>
<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
<file poster="Firelink Fixture" date="1500000000" subject="Firelink fixture &quot;fixture.bin&quot; (1/1)">
<groups><group>alt.binaries.test</group></groups>
<segments><segment bytes="32" number="1">synthetic-fixture@firelink.invalid</segment></segments>
</file></nzb>"#;
        let id = session
            .append("fixture.nzb", nzb, "firelink-fixture")
            .await
            .unwrap();
        let queue = session.queue().await.unwrap();
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].id, id);
        assert_eq!(queue[0].dupe_key, "firelink-fixture");
        assert_eq!(queue[0].nzb_name, "fixture");
        assert_eq!(queue[0].status, "PAUSED");
        assert_eq!(queue[0].bytes(), (0, 32));
        assert!(session.history().await.unwrap().is_empty());
        session.stop().await.unwrap();
        let restarted = Session::spawn(&engine, &dir, &provider).await.unwrap();
        assert_eq!(restarted.queue().await.unwrap()[0].id, id);
        assert_eq!(
            restarted.rpc::<Value>("status", json!([])).await.unwrap()["DownloadPaused"],
            true
        );
        assert_eq!(
            restarted.queue().await.unwrap()[0].dupe_key,
            "firelink-fixture"
        );
        // Exercise the independent handoff client against a real running server.
        let server = url::Url::parse(&restarted.endpoint).unwrap();
        let version =
            crate::nzbget_remote::request(server.clone(), "firelink", &restarted.token, None)
                .await
                .unwrap();
        assert!(!version.is_empty());
        let second = String::from_utf8(nzb.to_vec())
            .unwrap()
            .replace("fixture", "external");
        let external = crate::nzbget_remote::request(
            server,
            "firelink",
            &restarted.token,
            Some(("external.nzb".into(), second.into_bytes())),
        )
        .await
        .unwrap();
        assert_ne!(external, id.to_string());
        assert!(restarted
            .queue()
            .await
            .unwrap()
            .iter()
            .any(|entry| entry.id == id && entry.status == "PAUSED"));
        restarted.resume(id).await.unwrap();
        assert_eq!(
            restarted.rpc::<Value>("status", json!([])).await.unwrap()["DownloadPaused"],
            false
        );
        restarted.stop().await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires openssl and an extracted native NZBGet payload"]
    async fn downloads_and_decodes_a_tls_nntp_article() {
        use rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};
        use std::{
            io::{BufRead, BufReader, Write},
            sync::Arc,
        };

        let native =
            std::path::PathBuf::from(std::env::var_os("FIRELINK_TEST_NZBGET_NATIVE").unwrap());
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        let engine = root.join("engine");
        std::fs::create_dir(&engine).unwrap();
        for binary in ["nzbget", "7za", "unrar"] {
            let name = format!("{binary}{}", crate::platform::executable_suffix());
            std::fs::copy(native.join(&name), engine.join(&name)).unwrap();
        }
        let cert = engine.join("cacert.pem");
        let key = root.join("fixture.key");
        let openssl = Command::new("openssl")
            .args([
                "req",
                "-x509",
                "-nodes",
                "-newkey",
                "rsa:2048",
                "-days",
                "1",
                "-subj",
                "/CN=127.0.0.1",
                "-addext",
                "subjectAltName=IP:127.0.0.1",
                "-keyout",
            ])
            .arg(&key)
            .arg("-out")
            .arg(&cert)
            .output()
            .await
            .unwrap();
        assert!(
            openssl.status.success(),
            "{}",
            String::from_utf8_lossy(&openssl.stderr)
        );
        let config = rustls::ServerConfig::builder_with_provider(
            rustls::crypto::aws_lc_rs::default_provider().into(),
        )
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from_pem_file(cert).unwrap()],
            PrivateKeyDer::from_pem_file(key).unwrap(),
        )
        .unwrap();
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let listener_task = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let socket = socket.into_std().unwrap();
            tokio::task::spawn_blocking(move || {
                socket.set_nonblocking(false).unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
                let connection = rustls::ServerConnection::new(Arc::new(config)).unwrap();
                let mut peer = BufReader::new(rustls::StreamOwned::new(connection, socket));
                peer.get_mut().write_all(b"200 Firelink test news server\r\n").unwrap();
                let mut line = String::new();
                let mut saw_article = false;
                loop {
                    line.clear();
                    if peer.read_line(&mut line).unwrap_or(0) == 0 { break; }
                    let response: &[u8] = match line.trim_end() {
                        "AUTHINFO USER firelink" => b"381 Password required\r\n",
                        "AUTHINFO PASS fixture" => b"281 Authentication accepted\r\n",
                        "MODE READER" => b"200 Reader mode\r\n",
                        "CAPABILITIES" => b"101 Capabilities\r\nVERSION 2\r\nREADER\r\nAUTHINFO USER\r\n.\r\n",
                        "GROUP alt.binaries.test" => b"211 1 1 1 alt.binaries.test\r\n",
                        "BODY <tls-fixture@firelink.invalid>" => {
                            saw_article = true;
                            b"222 1 <tls-fixture@firelink.invalid>\r\n=ybegin line=128 size=17 name=fixture.bin\r\np\x93\x9c\x8f\x96\x93\x98\x95J\x90\x93\xa2\x9e\x9f\x9c\x8f4\r\n=yend size=17 crc32=e9a72c82\r\n.\r\n"
                        }
                        "QUIT" => {
                            let _ = peer.get_mut().write_all(b"205 Closing connection\r\n");
                            break;
                        }
                        _ => b"500 Unknown command\r\n",
                    };
                    peer.get_mut().write_all(response).unwrap();
                }
                assert!(saw_article, "the TLS connection never received the article request");
            }).await.unwrap();
        });

        let job_dir = root.join("job");
        let session = Session::spawn(
            &engine,
            &job_dir,
            &Provider {
                host: "127.0.0.1",
                port,
                username: "firelink",
                password: "fixture",
                connections: 1,
            },
        )
        .await
        .unwrap();
        let id = session.append("fixture.nzb", br#"<?xml version="1.0" encoding="UTF-8"?>
<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
<file poster="Firelink Fixture" date="1500000000" subject="Firelink fixture &quot;fixture.bin&quot; (1/1)">
<groups><group>alt.binaries.test</group></groups>
<segments><segment bytes="17" number="1">tls-fixture@firelink.invalid</segment></segments>
</file></nzb>"#, "fixture").await.unwrap();
        session.resume(id).await.unwrap();
        let completed = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                if let Some(entry) = session
                    .history()
                    .await
                    .unwrap()
                    .into_iter()
                    .find(|entry| entry.id == id)
                {
                    break entry;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("NZBGet finished the TLS test job");
        assert!(
            completed.status.starts_with("SUCCESS/"),
            "{}",
            completed.status
        );
        session.stop().await.unwrap();
        assert_eq!(
            std::fs::read(job_dir.join("complete/fixture/fixture.bin")).unwrap(),
            b"Firelink fixture\n"
        );
        listener_task.await.unwrap();
    }
}
