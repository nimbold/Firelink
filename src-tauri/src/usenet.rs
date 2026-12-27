//! Firelink-owned settings, descriptors, and queue jobs for the optional Usenet engine.
use serde::{Deserialize, Serialize};
use std::{
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    nzbget_session::{Provider, Session, MAX_NZB_BYTES},
    queue::{SpawnPayload, MEDIA_RUN_CANCELLED},
};

const URL_PREFIX: &str = "firelink-nzb://";
const CREDENTIAL_PREFIX: &str = "usenet-provider-";
const REMOTE_CREDENTIAL_PREFIX: &str = "usenet-remote-";
static CONFIG_GATE: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());
static SETTINGS_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Copy)]
enum CredentialKind {
    Provider,
    Remote,
}

impl CredentialKind {
    fn prefix(self) -> &'static str {
        match self {
            Self::Provider => CREDENTIAL_PREFIX,
            Self::Remote => REMOTE_CREDENTIAL_PREFIX,
        }
    }

    fn slot(self, settings: &mut Settings) -> (&mut Option<String>, &mut Option<String>) {
        match self {
            Self::Provider => (&mut settings.credential_id, &mut settings.pending_deletion),
            Self::Remote => (
                &mut settings.remote.credential_id,
                &mut settings.remote.pending_deletion,
            ),
        }
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSettings {
    #[serde(default)]
    server: String,
    #[serde(default)]
    username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending_deletion: Option<String>,
}

impl RemoteSettings {
    fn is_empty(&self) -> bool {
        self.server.is_empty()
            && self.username.is_empty()
            && self.credential_id.is_none()
            && self.pending_deletion.is_none()
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Settings {
    enabled: bool,
    host: String,
    port: u16,
    username: String,
    connections: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_id: Option<String>,
    // Persist the cleanup obligation across a crash on either side of key rotation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pending_deletion: Option<String>,
    #[serde(default, skip_serializing_if = "RemoteSettings::is_empty")]
    remote: RemoteSettings,
}

fn data_dir(app: &AppHandle) -> PathBuf {
    app.state::<crate::AppState>()
        .storage_layout
        .data_dir()
        .join("usenet")
}

async fn read_settings_locked(app: &AppHandle) -> Result<Settings, String> {
    let _lock = SETTINGS_LOCK.lock().await;
    read_settings(app).await
}

async fn read_settings(app: &AppHandle) -> Result<Settings, String> {
    let file = data_dir(app).join("settings.json");
    if crate::path_has_symlink_component(&file) {
        return Err("Invalid Usenet settings path.".into());
    }
    match tokio::fs::read(file).await {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|_| "Usenet settings could not be read.".into())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Settings {
            port: 563,
            connections: 8,
            ..Settings::default()
        }),
        Err(error) => Err(error.to_string()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublicSettings {
    enabled: bool,
    host: String,
    port: u16,
    username: String,
    connections: u8,
    has_credentials: bool,
    has_pending_credential_cleanup: bool,
    remote_server: String,
    remote_username: String,
    remote_has_credentials: bool,
    remote_has_pending_credential_cleanup: bool,
}

impl From<Settings> for PublicSettings {
    fn from(value: Settings) -> Self {
        Self {
            enabled: value.enabled,
            host: value.host,
            port: value.port,
            username: value.username,
            connections: value.connections,
            has_credentials: value.credential_id.is_some(),
            has_pending_credential_cleanup: value.pending_deletion.is_some(),
            remote_server: value.remote.server,
            remote_username: value.remote.username,
            remote_has_credentials: value.remote.credential_id.is_some(),
            remote_has_pending_credential_cleanup: value.remote.pending_deletion.is_some(),
        }
    }
}

#[tauri::command]
pub(crate) async fn get_usenet_settings(
    caller: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<PublicSettings, String> {
    crate::properties_window::ensure_main_window(&caller)?;
    read_settings_locked(&app).await.map(Into::into)
}

#[tauri::command]
pub(crate) async fn save_usenet_settings(
    caller: tauri::WebviewWindow,
    app: AppHandle,
    enabled: bool,
    host: String,
    port: u16,
    username: String,
    connections: u8,
    password: Option<String>,
) -> Result<(), String> {
    crate::properties_window::ensure_main_window(&caller)?;
    let _guard = CONFIG_GATE
        .try_write()
        .map_err(|_| "Pause active Usenet downloads before changing Usenet settings.")?;
    let _lock = SETTINGS_LOCK.lock().await;
    let mut settings = read_settings(&app).await?;
    if enabled {
        finish_credential_cleanup(&app, &mut settings, CredentialKind::Provider).await?;
    }
    let previous_key = settings.credential_id.clone();
    if let Some(id) = &previous_key {
        validate_key(id, CredentialKind::Provider)?;
    }
    let mut new_key = None;
    if enabled {
        let host = host.trim();
        let username = username.trim();
        let saved_password = match (&password, &previous_key) {
            (None, Some(id))
                if settings.host == host
                    && settings.port == port
                    && settings.username == username =>
            {
                Some(read_password(app.clone(), id.clone(), CredentialKind::Provider).await?)
            }
            _ => None,
        };
        let pass = password
            .as_deref()
            .or(saved_password.as_deref())
            .unwrap_or_default();
        Provider {
            host,
            port,
            username,
            password: pass,
            connections,
        }
        .validate()?;
        crate::nzbget_engine::installed_engine(&app).await?;
        if let Some(pass) = password {
            if !pass.is_empty() {
                new_key = Some(
                    store_credential(&app, &mut settings, CredentialKind::Provider, pass).await?,
                );
            }
        }
        let credential_id =
            new_key.or_else(|| previous_key.clone().filter(|_| saved_password.is_some()));
        let pending_deletion = previous_key.filter(|id| credential_id.as_ref() != Some(id));
        if pending_deletion.is_some() {
            crate::require_keychain_access(&app.state::<crate::AppState>())?;
        }
        settings = Settings {
            enabled,
            host: host.to_string(),
            port,
            username: username.to_string(),
            connections,
            credential_id,
            pending_deletion,
            remote: settings.remote,
        };
    } else {
        settings.enabled = false;
    }
    write_settings(&app, &settings).await?;
    if enabled {
        finish_credential_cleanup(&app, &mut settings, CredentialKind::Provider).await?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn save_remote_usenet_settings(
    caller: tauri::WebviewWindow,
    app: AppHandle,
    server: String,
    username: String,
    password: Option<String>,
) -> Result<(), String> {
    crate::properties_window::ensure_main_window(&caller)?;
    let server = server.trim();
    let username = username.trim();
    crate::nzbget_remote::endpoint(server)?;
    crate::nzbget_remote::validate_username(username)?;
    let _lock = SETTINGS_LOCK.lock().await;
    let mut settings = read_settings(&app).await?;
    finish_credential_cleanup(&app, &mut settings, CredentialKind::Remote).await?;
    let previous_key = settings.remote.credential_id.clone();
    if let Some(id) = &previous_key {
        validate_key(id, CredentialKind::Remote)?;
    }
    let keep_saved = password.is_none()
        && resolve_remote_credential_id(&settings, server, username).is_some();
    let new_key = match password {
        Some(pass) if !pass.is_empty() => {
            Some(store_credential(&app, &mut settings, CredentialKind::Remote, pass).await?)
        }
        _ => None,
    };
    let credential_id = new_key.or_else(|| previous_key.clone().filter(|_| keep_saved));
    let pending_deletion = previous_key.filter(|id| credential_id.as_ref() != Some(id));
    if pending_deletion.is_some() {
        crate::require_keychain_access(&app.state::<crate::AppState>())?;
    }
    settings.remote = RemoteSettings {
        server: server.to_string(),
        username: username.to_string(),
        credential_id,
        pending_deletion,
    };
    write_settings(&app, &settings).await?;
    finish_credential_cleanup(&app, &mut settings, CredentialKind::Remote).await
}

fn resolve_remote_credential_id<'a>(
    settings: &'a Settings,
    server: &str,
    username: &str,
) -> Option<&'a str> {
    if settings.remote.server == server && settings.remote.username == username {
        settings.remote.credential_id.as_deref()
    } else {
        None
    }
}

pub(crate) async fn resolve_remote_password(
    app: &AppHandle,
    server: &str,
    username: &str,
) -> Result<String, String> {
    let _lock = SETTINGS_LOCK.lock().await;
    let settings = read_settings(app).await?;
    match resolve_remote_credential_id(&settings, server, username) {
        Some(id) => read_password(app.clone(), id.to_owned(), CredentialKind::Remote).await,
        None => Ok(String::new()),
    }
}

async fn store_credential(
    app: &AppHandle,
    settings: &mut Settings,
    kind: CredentialKind,
    pass: String,
) -> Result<String, String> {
    crate::require_keychain_access(&app.state::<crate::AppState>())?;
    let id = format!("{}{}", kind.prefix(), uuid::Uuid::new_v4());
    *kind.slot(settings).1 = Some(id.clone());
    write_settings(app, settings).await?;
    let key = id.clone();
    tokio::task::spawn_blocking(move || crate::db::set_keychain_password(&key, &pass))
        .await
        .map_err(|error| error.to_string())??;
    Ok(id)
}

async fn finish_credential_cleanup(
    app: &AppHandle,
    settings: &mut Settings,
    kind: CredentialKind,
) -> Result<(), String> {
    let (current, pending) = kind.slot(settings);
    let Some(id) = pending.take() else {
        return Ok(());
    };
    validate_key(&id, kind)?;
    if current.as_ref() == Some(&id) {
        return Err("Invalid Usenet credential cleanup record.".into());
    }
    crate::require_keychain_access(&app.state::<crate::AppState>())?;
    tokio::task::spawn_blocking(move || crate::db::delete_keychain_password(&id))
        .await
        .map_err(|e| e.to_string())??;
    write_settings(app, settings).await
}

async fn clear_credentials(
    app: &AppHandle,
    settings: &mut Settings,
    kind: CredentialKind,
    reset: bool,
) -> Result<(), String> {
    finish_credential_cleanup(app, settings, kind).await?;
    let pending_deletion = kind.slot(settings).0.take();
    if let Some(id) = &pending_deletion {
        validate_key(id, kind)?;
        crate::require_keychain_access(&app.state::<crate::AppState>())?;
    }
    if reset {
        match kind {
            CredentialKind::Provider => {
                let remote = std::mem::take(&mut settings.remote);
                *settings = Settings {
                    port: 563,
                    connections: 8,
                    remote,
                    ..Settings::default()
                };
            }
            CredentialKind::Remote => {
                settings.remote = RemoteSettings::default();
            }
        }
    }
    *kind.slot(settings).1 = pending_deletion;
    write_settings(app, settings).await?;
    finish_credential_cleanup(app, settings, kind).await
}

async fn write_settings(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let dir = data_dir(app);
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|error| error.to_string())?;
    if crate::path_has_symlink_component(&dir) {
        return Err("Usenet settings require an app data directory without symbolic links.".into());
    }
    let bytes = serde_json::to_vec(settings).map_err(|error| error.to_string())?;
    crate::platform::atomic_write_replace(&dir.join("settings.json"), &bytes)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn manage_nzbget(
    caller: tauri::WebviewWindow,
    app: AppHandle,
    action: String,
    archive: Option<PathBuf>,
    expected: Option<String>,
    proxy: Option<String>,
) -> Result<crate::nzbget_engine::EngineStatus, String> {
    crate::properties_window::ensure_main_window(&caller)?;
    if matches!(action.as_str(), "status" | "check") {
        let _guard = CONFIG_GATE.read().await;
        return crate::nzbget_engine::manage(&app, &action, None, None, proxy.as_deref()).await;
    }
    if matches!(action.as_str(), "forgetRemotePassword" | "resetRemoteServer") {
        {
            let _lock = SETTINGS_LOCK.lock().await;
            let mut settings = read_settings(&app).await?;
            clear_credentials(
                &app,
                &mut settings,
                CredentialKind::Remote,
                action == "resetRemoteServer",
            )
            .await?;
        }
        let _guard = CONFIG_GATE.read().await;
        return crate::nzbget_engine::manage(&app, "status", None, None, None).await;
    }
    let _guard = CONFIG_GATE
        .try_write()
        .map_err(|_| "Pause active Usenet downloads before managing NZBGet.")?;
    if matches!(
        action.as_str(),
        "remove" | "forgetPassword" | "resetProvider"
    ) {
        let _lock = SETTINGS_LOCK.lock().await;
        let mut settings = read_settings(&app).await?;
        if settings.enabled {
            return Err("Disable Usenet first.".into());
        }
        if action != "remove" {
            clear_credentials(
                &app,
                &mut settings,
                CredentialKind::Provider,
                action == "resetProvider",
            )
            .await?;
            return crate::nzbget_engine::manage(&app, "status", None, None, None).await;
        }
    }
    crate::nzbget_engine::manage(&app, &action, archive, expected, proxy.as_deref()).await
}

fn validate_key(id: &str, kind: CredentialKind) -> Result<(), String> {
    if !id
        .strip_prefix(kind.prefix())
        .is_some_and(|value| uuid::Uuid::parse_str(value).is_ok())
    {
        return Err("The Usenet credential reference is invalid.".into());
    }
    Ok(())
}

async fn read_password(
    app: AppHandle,
    id: String,
    kind: CredentialKind,
) -> Result<String, String> {
    validate_key(&id, kind)?;
    crate::require_keychain_access(&app.state::<crate::AppState>())?;
    tokio::task::spawn_blocking(move || crate::db::get_keychain_password(&id))
        .await
        .map_err(|error| error.to_string())?
}

pub(crate) fn is_nzb_reference(url: &str) -> bool {
    url.starts_with(URL_PREFIX)
}

fn job_dir(app: &AppHandle, id: &str, url: &str) -> Result<PathBuf, String> {
    let reference = url
        .strip_prefix(URL_PREFIX)
        .ok_or("Invalid NZB reference.")?;
    let reference_id = uuid::Uuid::parse_str(reference).map_err(|_| "Invalid NZB reference.")?;
    if reference != reference_id.to_string() || reference != id {
        return Err("The NZB descriptor belongs to another download.".into());
    }
    let dir = data_dir(app).join("jobs").join(reference);
    if crate::path_has_symlink_component(&dir) {
        return Err("The NZB descriptor path contains a symbolic link.".into());
    }
    Ok(dir)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportedNzb {
    id: String,
    url: String,
    file_name: String,
}

#[tauri::command]
pub(crate) async fn import_nzb(
    caller: tauri::WebviewWindow,
    app: AppHandle,
    path: PathBuf,
) -> Result<ImportedNzb, String> {
    crate::properties_window::ensure_main_window(&caller)?;
    let _guard = CONFIG_GATE.read().await;
    if !read_settings_locked(&app).await?.enabled {
        return Err("Enable Usenet in Settings first.".into());
    }
    let file_name = descriptor_name(&path)?;
    let id = uuid::Uuid::new_v4().to_string();
    let url = format!("{URL_PREFIX}{id}");
    let dir = job_dir(&app, &id, &url)?;
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let bytes = read_descriptor(&path)?;
        std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        if let Err(error) = std::fs::write(dir.join("source.nzb"), bytes) {
            let _ = std::fs::remove_dir_all(dir);
            return Err(error.to_string());
        }
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(ImportedNzb { id, url, file_name })
}

pub(crate) fn descriptor_name(path: &Path) -> Result<String, String> {
    if !path.is_absolute()
        || !path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("nzb"))
        || crate::path_has_symlink_component(path)
    {
        return Err("Choose a local .nzb file.".into());
    }
    let file_name = path
        .file_stem()
        .and_then(|name| name.to_str())
        .ok_or("The NZB filename is invalid.")?;
    let file_name = crate::download_ownership::canonical_download_filename(file_name);
    Ok(file_name)
}

pub(crate) fn read_descriptor(path: &Path) -> Result<Vec<u8>, String> {
    let metadata = std::fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if !metadata.is_file()
        || crate::metadata_is_link_or_reparse(&metadata)
        || !(1..=MAX_NZB_BYTES as u64).contains(&metadata.len())
    {
        return Err("Choose an NZB descriptor between 1 byte and 16 MiB.".into());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .map_err(|error| error.to_string())?
        .take(MAX_NZB_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.is_empty() || bytes.len() > MAX_NZB_BYTES {
        return Err("Choose an NZB descriptor between 1 byte and 16 MiB.".into());
    }
    Ok(bytes)
}

pub(crate) async fn validate_redownload(app: &AppHandle, id: &str) -> Result<(), String> {
    if !read_settings_locked(app).await?.enabled {
        return Err("Enable Usenet in Settings before restarting this download.".into());
    }
    let dir = job_dir(app, id, &format!("{URL_PREFIX}{id}"))?;
    crate::nzbget_engine::installed_engine(app).await?;
    read_descriptor(&dir.join("source.nzb"))?;
    Ok(())
}

pub(crate) async fn reset_managed_job(app: &AppHandle, id: &str) -> Result<(), String> {
    let dir = job_dir(app, id, &format!("{URL_PREFIX}{id}"))?;
    let mut entries = tokio::fs::read_dir(dir)
        .await
        .map_err(|error| error.to_string())?;
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|error| error.to_string())?
    {
        if entry.file_name() == "source.nzb" {
            continue;
        }
        let file_type = entry.file_type().await.map_err(|error| error.to_string())?;
        if file_type.is_dir() {
            tokio::fs::remove_dir_all(entry.path()).await
        } else {
            tokio::fs::remove_file(entry.path()).await
        }
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub(crate) async fn remove_managed_job(app: &AppHandle, id: &str) -> Result<(), String> {
    if !uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id) {
        return Ok(());
    }
    let expected = data_dir(app).join("jobs").join(id);
    if !expected.join("source.nzb").is_file() {
        return Ok(());
    }
    let dir = job_dir(app, id, &format!("{URL_PREFIX}{id}"))?;
    match tokio::fs::remove_dir_all(dir).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) async fn validate_enqueue(
    app: &AppHandle,
    item: &crate::queue::EnqueueItem,
) -> Result<(), String> {
    if item.is_torrent.unwrap_or(false)
        || item.replace_existing_fingerprint.is_some()
        || item.mirrors.as_ref().is_some_and(|value| !value.is_empty())
    {
        return Err(
            "A Usenet job requires its original NZB descriptor and a new destination folder."
                .into(),
        );
    }
    let dir = job_dir(app, &item.id, &item.url)?;
    let target =
        crate::download_ownership::expected_primary_path(app, &item.destination, &item.filename)?;
    if recover_published_output(&dir, &target)?.is_some() {
        return Ok(());
    }
    let settings = read_settings_locked(app).await?;
    let proxy_bypass = crate::network::load_proxy_bypass(app).await;
    let usenet_bypassed = !proxy_bypass.trim().is_empty()
        && (crate::network::proxy_bypass_has_wildcard_all(&proxy_bypass)
            || (!settings.host.trim().is_empty()
                && crate::network::host_matches_proxy_bypass_with_port(
                    settings.host.trim(),
                    Some(settings.port),
                    &proxy_bypass,
                )));
    if !usenet_bypassed
        && matches!(
            crate::network::NetworkRoute::from_proxy(item.proxy.as_deref()),
            crate::network::NetworkRoute::Proxy(_)
        )
    {
        return Err("Usenet requires a direct TLS connection to its provider. Turn off the download proxy before starting this job.".into());
    }
    if !settings.enabled {
        return Err("Enable Usenet in Settings before starting this download.".into());
    }
    tokio::task::spawn_blocking(move || read_descriptor(&dir.join("source.nzb")))
        .await
        .map_err(|error| error.to_string())??;
    Ok(())
}

pub(crate) async fn run(
    app: &AppHandle,
    id: &str,
    payload: &SpawnPayload,
    generation: u64,
    cancel: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<PathBuf, String> {
    if *cancel.borrow() {
        return Err(MEDIA_RUN_CANCELLED.into());
    }
    let _guard = tokio::select! {
        _ = cancel.changed() => return Err(MEDIA_RUN_CANCELLED.into()),
        guard = CONFIG_GATE.read() => guard,
    };
    let dir = job_dir(app, id, &payload.url)?;
    let target = crate::download_ownership::expected_primary_path(
        app,
        &payload.destination,
        &payload.filename,
    )?;
    if let Some(files) = recover_published_output(&dir, &target)? {
        let mut targets = files.clone();
        targets.push(target.clone());
        let _locks = crate::lock_download_targets(&mut targets).await;
        let files = recover_published_output(&dir, &target)?
            .ok_or("The Usenet destination changed during completion.")?;
        register_published_output(app, id, &target, &files)?;
        clear_completed_payload(&dir).await;
        return Ok(target);
    }
    if target.exists() {
        return Err("The Usenet destination folder already exists.".into());
    }
    if *cancel.borrow() {
        return Err(MEDIA_RUN_CANCELLED.into());
    }
    let settings = tokio::select! {
        _ = cancel.changed() => return Err(MEDIA_RUN_CANCELLED.into()),
        settings = read_settings_locked(app) => settings?,
    };
    if !settings.enabled {
        return Err("Enable Usenet in Settings before starting this download.".into());
    }
    let engine = crate::nzbget_engine::installed_engine(app).await?;
    let password = match settings.credential_id {
        Some(key) => read_password(app.clone(), key, CredentialKind::Provider).await?,
        None => String::new(),
    };
    if *cancel.borrow() {
        return Err(MEDIA_RUN_CANCELLED.into());
    }
    let session = Session::spawn(
        &engine,
        &dir,
        &Provider {
            host: &settings.host,
            port: settings.port,
            username: &settings.username,
            password: &password,
            connections: settings.connections,
        },
    )
    .await?;
    let result = track_job(
        app,
        &session,
        id,
        &dir,
        &payload.filename,
        generation,
        cancel,
    )
    .await;
    let stopped = session.stop().await;
    result?;
    stopped?;
    let source = dir.join("complete");
    let destination = target.clone();
    let copy_cancel = cancel.clone();
    let staged = tokio::task::spawn_blocking(move || {
        stage_output(&source, &destination, &|| *copy_cancel.borrow())
    })
    .await
    .map_err(|error| error.to_string())?;
    if *cancel.borrow() {
        return Err(MEDIA_RUN_CANCELLED.into());
    }
    let staged = staged?;
    let files: Vec<_> = staged
        .record
        .files
        .iter()
        .map(|path| target.join(path))
        .collect();
    {
        let mut targets = files.clone();
        targets.push(target.clone());
        let _locks = crate::lock_download_targets(&mut targets).await;
        crate::ensure_enqueue_output_paths_unclaimed(app, id, &targets)?;
        if *cancel.borrow() {
            return Err(MEDIA_RUN_CANCELLED.into());
        }
        let publish_job = dir.clone();
        tokio::task::spawn_blocking(move || staged.publish(&publish_job))
            .await
            .map_err(|error| error.to_string())??;
        register_published_output(app, id, &target, &files)?;
    }
    clear_completed_payload(&dir).await;
    Ok(target)
}

fn register_published_output(
    app: &AppHandle,
    id: &str,
    target: &Path,
    files: &[PathBuf],
) -> Result<(), String> {
    crate::ensure_enqueue_output_paths_unclaimed(app, id, files)?;
    crate::download_ownership::set_owned_paths_with_primary(app, id, target, files)
}

async fn clear_completed_payload(job_dir: &Path) {
    let payload = job_dir.join("complete");
    if !crate::path_has_symlink_component(&payload) {
        let _ = tokio::fs::remove_dir_all(payload).await;
    }
}

pub(crate) fn recovered_files(
    app: &AppHandle,
    id: &str,
    url: &str,
    target: &Path,
) -> Result<Option<Vec<PathBuf>>, String> {
    recover_published_output(&job_dir(app, id, url)?, target)
}

async fn track_job(
    app: &AppHandle,
    session: &Session,
    id: &str,
    dir: &Path,
    filename: &str,
    generation: u64,
    cancel: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<(), String> {
    let queue = session.queue().await?;
    let history = session.history().await?;
    if queue
        .iter()
        .any(|entry| entry.dupe_key != id || entry.id <= 0)
        || history
            .iter()
            .any(|entry| entry.dupe_key != id || entry.id <= 0)
    {
        return Err("The private NZBGet queue belongs to a different download.".into());
    }
    let job = match (queue.as_slice(), history.as_slice()) {
        ([entry], []) => entry.id,
        ([active], [done]) if active.id == done.id => return terminal(&done.status),
        ([], [entry]) => return terminal(&entry.status),
        ([], []) => {
            let descriptor = dir.join("source.nzb");
            let bytes = tokio::task::spawn_blocking(move || read_descriptor(&descriptor))
                .await
                .map_err(|error| error.to_string())??;
            session
                .append(&format!("{filename}.nzb"), &bytes, id)
                .await?
        }
        _ => return Err("The private NZBGet queue contains unexpected jobs.".into()),
    };
    if *cancel.borrow() {
        return Err(MEDIA_RUN_CANCELLED.into());
    }
    // Recheck after append and before releasing the startup pause.
    let current = session.queue().await?;
    if !matches!(current.as_slice(), [entry] if entry.id == job && entry.dupe_key == id) {
        let done = session.history().await?;
        if current.is_empty()
            && matches!(done.as_slice(), [entry] if entry.id == job && entry.dupe_key == id)
        {
            return terminal(&done[0].status);
        }
        return Err("The private NZBGet queue changed during startup.".into());
    }
    if *cancel.borrow() {
        return Err(MEDIA_RUN_CANCELLED.into());
    }
    let checkpoint = crate::load_progress_checkpoint_epoch(app, id)?;
    session.resume(job).await?;
    let resume_grace_until = std::time::Instant::now() + Duration::from_secs(5);
    let mut progress = crate::MediaProgressEmitterState::new();
    let mut reported_status = None;
    let mut last_processing_stage: Option<String> = None;
    let mut last_total_bytes: u64 = 0;
    loop {
        if *cancel.borrow() {
            return Err(MEDIA_RUN_CANCELLED.into());
        }
        if let Some(entry) = session
            .queue()
            .await?
            .into_iter()
            .find(|entry| entry.id == job && entry.dupe_key == id)
        {
            use crate::ipc::{DownloadStateEvent, DownloadStatus};
            let status = match entry.status.as_str() {
                "QUEUED" | "DOWNLOADING" | "FETCHING" | "PAUSED" => DownloadStatus::Downloading,
                _ => DownloadStatus::Processing,
            };
            if reported_status != Some(status.as_str()) {
                let _ = app.emit(
                    "download-state",
                    DownloadStateEvent::new(id, status)
                        .with_lifecycle_generation(generation),
                );
                reported_status = Some(status.as_str());
            }
            let (downloaded, total) = entry.bytes();
            if total > 0 {
                last_total_bytes = total;
            }
            let is_processing = matches!(status, DownloadStatus::Processing);
            if is_processing {
                if last_processing_stage.as_deref() != Some(entry.status.as_str()) {
                    // Reset the monotonic download-phase floor when entering
                    // post-processing or advancing between NZBGet stages so
                    // PostStageProgress (0..=1000) reflects actual stage work.
                    progress = crate::MediaProgressEmitterState::new();
                    last_processing_stage = Some(entry.status.clone());
                }
            } else {
                last_processing_stage = None;
            }
            let fraction = if is_processing {
                (f64::from(entry.stage_progress.min(1000)) / 1000.0).clamp(0.0, 1.0)
            } else if total > 0 {
                (downloaded as f64 / total as f64).clamp(0.0, 1.0)
            } else {
                0.0
            };
            crate::emit_media_progress(
                app,
                id,
                generation,
                &checkpoint,
                crate::MediaProgress {
                    fraction,
                    speed: if is_processing {
                        "Processing".to_string()
                    } else {
                        "-".to_string()
                    },
                    eta: "-".to_string(),
                    size: (total > 0).then(|| crate::download::format_size(total as f64)),
                    downloaded_bytes: Some(downloaded as f64),
                    total_bytes: (total > 0).then_some(total as f64),
                    total_is_estimate: false,
                    track_id: None,
                },
                1.0,
                &mut progress,
            );
            if entry.status == "PAUSED" && std::time::Instant::now() >= resume_grace_until {
                return Err("NZBGet paused this job before it could finish.".into());
            }
        } else if let Some(entry) = session
            .history()
            .await?
            .iter()
            .find(|entry| entry.id == job && entry.dupe_key == id)
        {
            if entry.status.starts_with("SUCCESS/") && last_total_bytes > 0 {
                let total = last_total_bytes as f64;
                let _ = app.emit(
                    "download-progress",
                    crate::DownloadProgressEvent {
                        id: id.to_string(),
                        fraction: 1.0,
                        speed: "0 B/s".to_string(),
                        eta: "-".to_string(),
                        size: Some(crate::download::format_size(total)),
                        size_is_final: true,
                        downloaded_bytes: Some(total),
                        total_bytes: Some(total),
                        total_is_estimate: Some(false),
                        active_connections: None,
                        requested_connections: None,
                        effective_connections: None,
                        num_seeders: None,
                        upload_speed: None,
                        uploaded_bytes: None,
                        torrent_seeded_seconds: None,
                        gid: None,
                        control_epoch: None,
                        owner_revision: None,
                        lifecycle_generation: Some(generation.to_string()),
                        progress_checkpoint_epoch: Some(checkpoint.clone()),
                    },
                );
            }
            return terminal(&entry.status);
        } else {
            return Err("NZBGet no longer owns this download.".into());
        }
        tokio::select! {
            _ = cancel.changed() => return Err(MEDIA_RUN_CANCELLED.into()),
            _ = tokio::time::sleep(Duration::from_millis(500)) => {}
        }
    }
}

fn terminal(status: &str) -> Result<(), String> {
    if status.starts_with("SUCCESS/") {
        return Ok(());
    }
    let safe_status: String = status
        .chars()
        .filter(|ch| ch.is_ascii_uppercase() || *ch == '/')
        .take(48)
        .collect();
    Err(format!(
        "NZBGet could not complete this download ({safe_status})."
    ))
}

#[derive(Deserialize, Serialize)]
struct PublishedOutput {
    target: PathBuf,
    identity: String,
    files: Vec<PathBuf>,
    #[serde(default)]
    file_identities: Option<Vec<String>>,
}

fn output_identity(file: &Path) -> Result<String, String> {
    let metadata = std::fs::symlink_metadata(file).map_err(|error| error.to_string())?;
    if !metadata.is_file() || crate::metadata_is_link_or_reparse(&metadata) {
        return Err("Invalid Usenet output file.".into());
    }
    Ok(crate::legacy_target_fingerprint(file, &metadata))
}

fn recover_published_output(job: &Path, target: &Path) -> Result<Option<Vec<PathBuf>>, String> {
    let bytes = match std::fs::read(job.join("published.json")) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let record: PublishedOutput =
        serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    if record.target != target || !target.exists() {
        return Ok(None);
    }
    if crate::path_has_symlink_component(target)
        || crate::platform::directory_identity(target).map_err(|error| error.to_string())?
            != record.identity
    {
        return Err("The Usenet destination changed during completion.".into());
    }
    let mut files = Vec::new();
    if record.files.is_empty()
        || record
            .file_identities
            .as_ref()
            .is_some_and(|ids| ids.len() != record.files.len())
    {
        return Err("Invalid Usenet completion journal.".into());
    }
    for (index, relative) in record.files.into_iter().enumerate() {
        if !relative
            .components()
            .all(|component| matches!(component, std::path::Component::Normal(_)))
        {
            return Err("Invalid file in the Usenet completion journal.".into());
        }
        let file = target.join(relative);
        if crate::path_has_symlink_component(&file) || !file.is_file() {
            return Err("A completed Usenet output file is missing or changed.".into());
        }
        if let Some(identities) = &record.file_identities {
            if output_identity(&file)? != identities[index] {
                return Err("A completed Usenet output file is missing or changed.".into());
            }
        }
        files.push(file);
    }
    Ok(Some(files))
}

struct StagedOutput {
    _stage: tempfile::TempDir,
    payload: PathBuf,
    record: PublishedOutput,
}

fn stage_output(
    source: &Path,
    target: &Path,
    cancelled: &impl Fn() -> bool,
) -> Result<StagedOutput, String> {
    let parent = target.parent().ok_or("Invalid Usenet destination.")?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    if crate::path_has_symlink_component(parent) || crate::path_has_symlink_component(source) {
        return Err("Usenet output paths cannot contain symbolic links.".into());
    }
    let canonical_parent = parent.canonicalize().map_err(|error| error.to_string())?;
    let canonical_source = source.canonicalize().map_err(|error| error.to_string())?;
    if crate::platform::path_is_within(&canonical_parent, &canonical_source) {
        return Err("Cannot stage Usenet output inside the engine payload.".into());
    }
    let stage = tempfile::Builder::new()
        .prefix(".firelink-nzb-")
        .tempdir_in(parent)
        .map_err(|error| error.to_string())?;
    let payload = stage.path().join("payload");
    std::fs::create_dir(&payload).map_err(|error| error.to_string())?;
    let mut files = Vec::new();
    copy_directory(source, &payload, &mut files, cancelled).map_err(|error| error.to_string())?;
    if files.is_empty() {
        return Err("NZBGet completed without producing any files.".into());
    }
    let record = PublishedOutput {
        target: target.to_path_buf(),
        identity: crate::platform::directory_identity(&payload)
            .map_err(|error| error.to_string())?,
        file_identities: Some(
            files
                .iter()
                .map(|name| output_identity(&payload.join(name)))
                .collect::<Result<_, _>>()?,
        ),
        files,
    };
    Ok(StagedOutput {
        _stage: stage,
        payload,
        record,
    })
}

impl StagedOutput {
    fn publish(self, job: &Path) -> Result<(), String> {
        let target = &self.record.target;
        if crate::path_has_symlink_component(target) || target.exists() {
            return Err("The Usenet destination folder already exists or changed.".into());
        }
        let mut journal =
            tempfile::NamedTempFile::new_in(job).map_err(|error| error.to_string())?;
        serde_json::to_writer(journal.as_file_mut(), &self.record)
            .map_err(|error| error.to_string())?;
        journal
            .as_file()
            .sync_all()
            .map_err(|error| error.to_string())?;
        journal
            .persist(job.join("published.json"))
            .map_err(|error| error.to_string())?;
        crate::platform::publish_new_file(&self.payload, target)
            .map_err(|error| format!("Could not publish Usenet output: {error}"))
    }
}

fn copy_directory(
    source: &Path,
    stage: &Path,
    files: &mut Vec<PathBuf>,
    cancelled: &impl Fn() -> bool,
) -> std::io::Result<()> {
    use std::io::Write;
    // Deep archive trees must not consume a stack frame and open directory
    // handle per level. Reuse the same buffer across the whole transfer.
    let mut pending = vec![PathBuf::new()];
    let mut buffer = vec![0; 64 * 1024];
    while let Some(prefix) = pending.pop() {
        for entry in std::fs::read_dir(source.join(&prefix))? {
            if cancelled() {
                return Err(std::io::ErrorKind::Interrupted.into());
            }
            let entry = entry?;
            let relative = prefix.join(entry.file_name());
            let metadata = std::fs::symlink_metadata(entry.path())?;
            if crate::metadata_is_link_or_reparse(&metadata)
                || (!metadata.is_dir() && !metadata.is_file())
            {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "Invalid NZBGet output entry.",
                ));
            }
            let destination = stage.join(&relative);
            if metadata.is_dir() {
                std::fs::create_dir(&destination)?;
                pending.push(relative);
            } else {
                let mut input = std::fs::File::open(entry.path())?;
                let mut output = std::fs::OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(destination)?;
                loop {
                    if cancelled() {
                        return Err(std::io::ErrorKind::Interrupted.into());
                    }
                    let count = input.read(&mut buffer)?;
                    if count == 0 {
                        break;
                    }
                    output.write_all(&buffer[..count])?;
                }
                output.sync_all()?;
                files.push(relative);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_settings_hide_current_and_retired_keys_and_load_legacy_data() {
        let mut settings: Settings = serde_json::from_str(
            r#"{"host":"example.org","port":563,"enabled":false,"username":"u","connections":8}"#,
        )
        .unwrap();
        let initial_public = PublicSettings::from(settings.clone());
        assert!(!initial_public.has_credentials);
        assert!(!initial_public.has_pending_credential_cleanup);
        assert!(initial_public.remote_server.is_empty());
        assert!(initial_public.remote_username.is_empty());
        assert!(!initial_public.remote_has_credentials);
        assert!(!initial_public.remote_has_pending_credential_cleanup);
        assert!(serde_json::to_value(&settings).unwrap().get("remote").is_none());

        // A pending cleanup record alone must not claim an active saved password.
        settings.pending_deletion = Some("old".into());
        let pending_public = PublicSettings::from(settings.clone());
        assert!(!pending_public.has_credentials);
        assert!(pending_public.has_pending_credential_cleanup);
        settings.credential_id = Some("current".into());
        let public = serde_json::to_value(PublicSettings::from(settings)).unwrap();
        assert_eq!(public["hasCredentials"], true);
        assert_eq!(public["hasPendingCredentialCleanup"], true);
        assert!(public.get("credentialId").is_none());
        assert!(public.get("pendingDeletion").is_none());
    }

    #[test]
    fn remote_settings_round_trip_hide_keys_and_scope_credentials_strictly() {
        let remote_id = format!("{REMOTE_CREDENTIAL_PREFIX}{}", uuid::Uuid::new_v4());
        let provider_id = format!("{CREDENTIAL_PREFIX}{}", uuid::Uuid::new_v4());
        assert!(validate_key(&remote_id, CredentialKind::Remote).is_ok());
        assert!(validate_key(&remote_id, CredentialKind::Provider).is_err());
        assert!(validate_key(&provider_id, CredentialKind::Provider).is_ok());
        assert!(validate_key(&provider_id, CredentialKind::Remote).is_err());

        let settings = Settings {
            enabled: false,
            host: "news.example.org".into(),
            port: 563,
            username: "provider-user".into(),
            connections: 8,
            credential_id: Some(provider_id.clone()),
            pending_deletion: None,
            remote: RemoteSettings {
                server: "https://nzb.example.com:6791".into(),
                username: "remote-user".into(),
                credential_id: Some(remote_id.clone()),
                pending_deletion: None,
            },
        };

        // Simulate restart: serialize to settings.json bytes and deserialize back.
        let persisted = serde_json::to_vec(&settings).unwrap();
        let restored: Settings = serde_json::from_slice(&persisted).unwrap();
        assert_eq!(restored.remote.server, "https://nzb.example.com:6791");
        assert_eq!(restored.remote.username, "remote-user");
        assert_eq!(
            resolve_remote_credential_id(
                &restored,
                "https://nzb.example.com:6791",
                "remote-user"
            ),
            Some(remote_id.as_str())
        );
        // Never leak a saved password when server or username changes.
        assert_eq!(
            resolve_remote_credential_id(
                &restored,
                "https://other.example.com:6791",
                "remote-user"
            ),
            None
        );
        assert_eq!(
            resolve_remote_credential_id(
                &restored,
                "https://nzb.example.com:6791",
                "other-user"
            ),
            None
        );

        let public = serde_json::to_value(PublicSettings::from(restored.clone())).unwrap();
        assert_eq!(public["remoteServer"], "https://nzb.example.com:6791");
        assert_eq!(public["remoteUsername"], "remote-user");
        assert_eq!(public["remoteHasCredentials"], true);
        assert_eq!(public["remoteHasPendingCredentialCleanup"], false);
        assert!(public.get("remote").is_none());

        let mut pending_only = restored;
        pending_only.remote.credential_id = None;
        pending_only.remote.pending_deletion = Some(remote_id);
        let pending_public = PublicSettings::from(pending_only);
        assert!(!pending_public.remote_has_credentials);
        assert!(pending_public.remote_has_pending_credential_cleanup);
    }

    fn publish_output(job: &Path, source: &Path, target: &Path) -> Result<Vec<PathBuf>, String> {
        stage_output(source, target, &|| false)?.publish(job)?;
        recover_published_output(job, target)?.ok_or("Missing published output".into())
    }

    #[test]
    fn publishes_multiple_files_and_recovers_without_replacing_another_folder() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let job = root.join("job");
        let source = job.join("complete");
        let target = root.join("download");
        std::fs::create_dir_all(source.join("nested")).unwrap();
        std::fs::write(source.join("cover.jpg"), "cover").unwrap();
        std::fs::write(source.join("nested/video.mp4"), "video").unwrap();

        let files = publish_output(&job, &source, &target).unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(
            std::fs::read_to_string(target.join("cover.jpg")).unwrap(),
            "cover"
        );
        assert_eq!(
            recover_published_output(&job, &target).unwrap(),
            Some(files)
        );
        let collision = root.join("collision");
        let staged = stage_output(&source, &collision, &|| false).unwrap();
        std::fs::create_dir(&collision).unwrap();
        std::fs::write(collision.join("user-file"), "untouched").unwrap();
        assert!(staged.publish(&job).is_err());
        assert_eq!(
            std::fs::read_to_string(collision.join("user-file")).unwrap(),
            "untouched"
        );
        assert!(recover_published_output(&job, &target).unwrap().is_some());
    }

    #[test]
    fn recovery_does_not_claim_a_replaced_file_inside_the_original_directory() {
        let root = tempfile::tempdir().unwrap();
        let job = root.path().canonicalize().unwrap();
        let source = job.join("complete");
        let target = job.join("download");
        std::fs::create_dir(&source).unwrap();
        std::fs::write(source.join("file"), "original").unwrap();
        publish_output(&job, &source, &target).unwrap();
        std::fs::rename(target.join("file"), target.join("moved")).unwrap();
        std::fs::write(target.join("file"), "new file").unwrap();
        assert!(recover_published_output(&job, &target).is_err());
    }

    #[test]
    fn stages_deep_trees_without_recursing_into_the_workspace() {
        let root = tempfile::tempdir().unwrap();
        let job = root.path().canonicalize().unwrap();
        let source = job.join("complete");
        let deep = (0..64).fold(source.clone(), |path, _| path.join("a"));
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join("file"), "content").unwrap();
        assert!(stage_output(&source, &source.join("inside"), &|| false).is_err());
        assert_eq!(
            publish_output(&job, &source, &job.join("download"))
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn cancelled_output_staging_never_publishes_or_discards_downloaded_data() {
        let root = tempfile::tempdir().unwrap();
        let root_path = root.path().canonicalize().unwrap();
        let source = root_path.join("source");
        let target = root_path.join("target");
        std::fs::create_dir(&source).unwrap();
        std::fs::write(source.join("fixture"), "important").unwrap();
        assert!(stage_output(&source, &target, &|| true).is_err());
        assert!(!target.exists());
        assert_eq!(
            std::fs::read_to_string(source.join("fixture")).unwrap(),
            "important"
        );
        assert_eq!(std::fs::read_dir(root_path).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn never_copies_a_symbolic_link_from_the_engine() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let job = root.join("job");
        let source = job.join("complete");
        std::fs::create_dir_all(&source).unwrap();
        let other = root.join("unrelated");
        std::fs::write(&other, "preserve").unwrap();
        std::os::unix::fs::symlink(&other, source.join("link")).unwrap();
        let target = root.join("download");
        assert!(publish_output(&job, &source, &target).is_err());
        assert!(!target.exists());
        assert_eq!(std::fs::read_to_string(other).unwrap(), "preserve");
    }
}
