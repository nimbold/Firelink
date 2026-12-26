use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Transaction};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

const DATABASE_NAME: &str = "firelink.sqlite";
const LEGACY_STORE_NAME: &str = "store.bin";
const LEGACY_BUNDLE_IDENTIFIER: &str = "com.nima.tauri-app";
const CURRENT_SCHEMA_VERSION: i64 = 6;
pub(crate) const TOKEN_CHANGED_NOTICE: &str = "pairing-token-changed";
pub const PAIRING_TOKEN_KEYCHAIN_ID: &str = "extension-pairing-token";
// Development builds are a different executable identity from the packaged
// app. Keep their credentials separate so a debug binary cannot trigger an
// access prompt for, or reuse, the release app's Keychain item.
#[cfg(debug_assertions)]
const KEYCHAIN_SERVICE: &str = "com.firelink.app.dev";
#[cfg(not(debug_assertions))]
const KEYCHAIN_SERVICE: &str = "com.firelink.app";
static KEYRING_OPERATION_LOCK: Mutex<()> = Mutex::new(());

fn is_database_path(path: &Path) -> bool {
    path.file_name().is_some_and(|name| {
        name == DATABASE_NAME
            || name
                .to_string_lossy()
                .starts_with(&format!("{DATABASE_NAME}.backup-"))
    })
}

/// Canonicalize only the parent directory so legitimate OS parent symlinks
/// (such as macOS `/var -> /private/var`) do not trip `SQLITE_OPEN_NOFOLLOW`,
/// while preserving the uncanonicalized leaf filename so symlinked database
/// files still fail closed across both our pre-check and `SQLITE_OPEN_NOFOLLOW`.
fn resolve_database_open_path(path: &Path) -> Result<PathBuf, rusqlite::Error> {
    let file_name = path
        .file_name()
        .ok_or_else(|| rusqlite::Error::InvalidPath(path.to_path_buf()))?;
    let canonical_parent = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => fs::canonicalize(parent),
        _ => std::env::current_dir().and_then(fs::canonicalize),
    }
    .map_err(|error| {
        rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CANTOPEN),
            Some(format!(
                "failed to resolve database parent directory '{}': {error}",
                path.display()
            )),
        )
    })?;
    let resolved = canonical_parent.join(file_name);
    if fs::symlink_metadata(&resolved)
        .is_ok_and(|metadata| metadata.file_type().is_symlink())
    {
        return Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CANTOPEN_SYMLINK),
            Some(format!(
                "refusing to open symbolic link database '{}'",
                path.display()
            )),
        ));
    }
    Ok(resolved)
}

/// Open Firelink's primary database with symlink rejection (`SQLITE_OPEN_NOFOLLOW`),
/// extended error codes, and filesystem-path semantics (no URI parsing).
fn open_primary_database(path: &Path) -> Result<Connection, rusqlite::Error> {
    let resolved = resolve_database_open_path(path)?;
    Connection::open_with_flags(
        resolved,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW
            | OpenFlags::SQLITE_OPEN_EXRESCODE,
    )
}

/// Open an existing backup or legacy database without creating missing files or
/// following symbolic links. Keeps `SQLITE_OPEN_READ_WRITE` (which falls back
/// to read-only on write-protected files) so SQLite can recover a hot rollback
/// journal if needed.
fn open_existing_database(path: &Path) -> Result<Connection, rusqlite::Error> {
    let resolved = resolve_database_open_path(path)?;
    Connection::open_with_flags(
        resolved,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW
            | OpenFlags::SQLITE_OPEN_EXRESCODE,
    )
}

pub struct DbState {
    conn: Mutex<Connection>,
    portable: bool,
    path: PathBuf,
}

impl DbState {
    pub fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, String> {
        self.conn
            .lock()
            .map_err(|_| "persistence database lock is unavailable".to_string())
    }

    pub fn checkpoint_wal(&self) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        }
    }

    /// Create an atomic `VACUUM INTO` snapshot before an in-app update and prune
    /// older `pre-update-` backups (retaining the 2 most recent). Portable builds
    /// skip raw backups to preserve their zero-secret-duplication invariant.
    pub fn create_pre_update_backup(&self, current_version: &str) -> Result<Option<PathBuf>, String> {
        if self.portable {
            return Ok(None);
        }
        let sanitized_version: String = current_version
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let reason = if sanitized_version.is_empty() {
            "pre-update".to_string()
        } else {
            format!("pre-update-v{sanitized_version}")
        };

        let backup_path = {
            let conn = self.lock()?;
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            backup_database(&conn, &self.path, &reason)?
        };

        if let Some(parent) = self.path.parent() {
            let prefix = format!("{DATABASE_NAME}.backup-pre-update-");
            if let Ok(entries) = fs::read_dir(parent) {
                let mut candidates: Vec<(std::time::SystemTime, PathBuf)> = entries
                    .filter_map(Result::ok)
                    .filter_map(|entry| {
                        let name = entry.file_name().to_str()?.to_string();
                        if !name.starts_with(&prefix) {
                            return None;
                        }
                        let meta = entry.metadata().ok()?;
                        if !meta.is_file() {
                            return None;
                        }
                        let modified = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                        Some((modified, entry.path()))
                    })
                    .collect();
                candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
                for (_, stale_path) in candidates.into_iter().skip(2) {
                    let _ = fs::remove_file(stale_path);
                }
            }
        }

        Ok(Some(backup_path))
    }

    /// Acquire the database only when it is immediately available. Shutdown
    /// uses this to keep terminal verification inside its bounded deadline.
    pub fn try_lock(&self) -> Option<std::sync::MutexGuard<'_, Connection>> {
        self.conn.try_lock().ok()
    }
}

#[derive(Default)]
struct LegacyData {
    settings: Option<String>,
    downloads: Vec<String>,
    queues: Vec<String>,
    download_groups: Option<String>,
    ownership: Vec<(String, String)>,
    owned_paths: Vec<(String, String)>,
    pairing_token: Option<String>,
}

pub fn init(storage_layout: &crate::storage::StorageLayout) -> Result<DbState, String> {
    init_at_path_internal(storage_layout.data_dir(), storage_layout.is_portable())
}

#[cfg(test)]
pub(crate) fn init_at_path(app_data_dir: &Path) -> Result<DbState, String> {
    init_at_path_internal(app_data_dir, false)
}

fn init_at_path_internal(
    app_data_dir: &Path,
    portable: bool,
) -> Result<DbState, String> {
    fs::create_dir_all(app_data_dir)
        .map_err(|error| format!("failed to create app data directory: {error}"))?;
    let database_path = app_data_dir.join(DATABASE_NAME);
    let existed = match fs::symlink_metadata(&database_path) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err(format!(
                "persistence database is a symbolic link: '{}'",
                database_path.display()
            ));
        }
        Ok(metadata) if !metadata.is_file() => {
            return Err(format!(
                "persistence database is not a regular file: '{}'",
                database_path.display()
            ));
        }
        Ok(_) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => {
            return Err(format!(
                "failed to inspect persistence database '{}': {error}",
                database_path.display()
            ));
        }
    };
    let mut connection = open_primary_database(&database_path)
        .map_err(|error| format!("failed to open database: {error}"))?;
    connection
        .busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|error| format!("failed to configure database busy timeout: {error}"))?;
    connection
        .execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA temp_store = MEMORY;",
        )
        .map_err(|error| format!("failed to configure database pragmas: {error}"))?;

    let version = connection
        .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
        .map_err(|error| format!("failed to read database schema version: {error}"))?;
    // Portable mode intentionally does not create raw migration backups:
    // those backups would duplicate any legacy transfer secrets beside the
    // executable. The imported data is sanitized before the portable DB is
    // used, and any legacy source is sanitized in place after a successful
    // import so it cannot remain as an unsanitized sidecar.
    if existed && version < CURRENT_SCHEMA_VERSION && !portable {
        backup_database(&connection, &database_path, &format!("schema-v{version}"))?;
    }
    migrate_schema(&mut connection, version)?;

    import_legacy_data(&mut connection, app_data_dir, portable)?;
    recover_downloads_from_migration_backup(&mut connection, app_data_dir, portable)?;
    recover_shutdown_terminal_journal(&mut connection)?;
    if portable {
        sanitize_persisted_downloads(&mut connection)?;
    }

    Ok(DbState {
        conn: Mutex::new(connection),
        portable,
        path: database_path,
    })
}

impl DbState {
    pub fn is_portable(&self) -> bool {
        self.portable
    }
}

fn migrate_schema(connection: &mut Connection, from_version: i64) -> Result<(), String> {
    if from_version > CURRENT_SCHEMA_VERSION {
        return Err(format!(
            "database schema version {from_version} is newer than supported version {CURRENT_SCHEMA_VERSION}"
        ));
    }

    let transaction = connection
        .transaction()
        .map_err(|error| format!("failed to begin database migration: {error}"))?;

    if from_version < 1 {
        transaction
            .execute_batch(
                "
                CREATE TABLE IF NOT EXISTS settings (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS queues (
                    id TEXT PRIMARY KEY,
                    data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS download_ownership (
                    id TEXT PRIMARY KEY,
                    primary_path TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS download_owned_paths (
                    id TEXT PRIMARY KEY,
                    paths TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS migration_events (
                    key TEXT PRIMARY KEY,
                    consumed INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS metadata (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                ",
            )
            .map_err(|error| format!("failed to create persistence tables: {error}"))?;

        if table_exists(&transaction, "downloads")? {
            let queue_id_not_null = column_is_not_null(&transaction, "downloads", "queue_id")?;
            if queue_id_not_null {
                transaction
                    .execute_batch(
                        "
                        DROP TABLE IF EXISTS downloads_v0;
                        ALTER TABLE downloads RENAME TO downloads_v0;
                        CREATE TABLE downloads (
                            id TEXT PRIMARY KEY,
                            status TEXT NOT NULL,
                            queue_id TEXT,
                            data TEXT NOT NULL
                        );
                        INSERT INTO downloads (id, status, queue_id, data)
                            SELECT id, status, queue_id, data FROM downloads_v0;
                        DROP TABLE downloads_v0;
                        ",
                    )
                    .map_err(|error| format!("failed to migrate downloads table: {error}"))?;
            }
        } else {
            transaction
                .execute_batch(
                    "
                    CREATE TABLE downloads (
                        id TEXT PRIMARY KEY,
                        status TEXT NOT NULL,
                        queue_id TEXT,
                        data TEXT NOT NULL
                    );
                    ",
                )
                .map_err(|error| format!("failed to create downloads table: {error}"))?;
        }
    }

    if from_version < 2 {
        transaction
            .execute_batch(
                "
                CREATE TABLE IF NOT EXISTS download_owned_paths (
                    id TEXT PRIMARY KEY,
                    paths TEXT NOT NULL
                );
                ",
            )
            .map_err(|error| format!("failed to migrate download ownership paths: {error}"))?;
    }

    if from_version < 3 {
        transaction
            .execute_batch(
                "
                CREATE TABLE IF NOT EXISTS download_removal_paths (
                    id TEXT PRIMARY KEY,
                    paths TEXT NOT NULL
                );
                ",
            )
            .map_err(|error| format!("failed to migrate torrent removal paths: {error}"))?;
    }

    if from_version < 4 {
        transaction.execute_batch("
            CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS download_removal_jobs (
                id TEXT PRIMARY KEY, data TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS download_removal_assets (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        ").map_err(|error| format!("failed to migrate removal jobs: {error}"))?;
    }

    if from_version < 5 {
        transaction
            .execute_batch(
                "
                CREATE TABLE IF NOT EXISTS shutdown_terminal_journal (
                    id TEXT PRIMARY KEY,
                    lifecycle_generation TEXT NOT NULL
                );
                ",
            )
            .map_err(|error| format!("failed to create shutdown terminal journal: {error}"))?;
    }

    if from_version < 6 {
        transaction
            .execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_downloads_status ON downloads(status);
                 CREATE INDEX IF NOT EXISTS idx_downloads_queue_id ON downloads(queue_id);",
            )
            .map_err(|error| format!("failed to create download indexes: {error}"))?;
    }

    transaction
        .pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION)
        .map_err(|error| format!("failed to update database schema version: {error}"))?;
    transaction
        .commit()
        .map_err(|error| format!("failed to commit database migration: {error}"))
}

fn import_legacy_data(
    connection: &mut Connection,
    app_data_dir: &Path,
    portable: bool,
) -> Result<(), String> {
    let legacy_app_dir = app_data_dir
        .parent()
        .map(|parent| parent.join(LEGACY_BUNDLE_IDENTIFIER));
    let candidates = [
        Some(app_data_dir.join(LEGACY_STORE_NAME)),
        legacy_app_dir.as_ref().map(|dir| dir.join(DATABASE_NAME)),
        legacy_app_dir
            .as_ref()
            .map(|dir| dir.join(LEGACY_STORE_NAME)),
    ];

    for candidate in candidates.into_iter().flatten() {
        if !candidate.exists() {
            continue;
        }
        let marker = format!("legacy-import:{}", candidate.to_string_lossy());
        if metadata_exists(connection, &marker)? {
            sanitize_legacy_source(&candidate, !portable)?;
            continue;
        }
        let backup = if !portable {
            if candidate
                .file_name()
                .is_some_and(|name| name == DATABASE_NAME)
            {
                let ro_flags = OpenFlags::SQLITE_OPEN_READ_ONLY
                    | OpenFlags::SQLITE_OPEN_NO_MUTEX
                    | OpenFlags::SQLITE_OPEN_NOFOLLOW
                    | OpenFlags::SQLITE_OPEN_EXRESCODE;
                let vacuum_backup = resolve_database_open_path(&candidate)
                    .ok()
                    .and_then(|resolved| Connection::open_with_flags(resolved, ro_flags).ok())
                    .and_then(|legacy_conn| backup_database(&legacy_conn, &candidate, "legacy-import").ok());
                match vacuum_backup {
                    Some(path) => Some(path),
                    None => Some(backup_file(&candidate, "legacy-import")?),
                }
            } else {
                Some(backup_file(&candidate, "legacy-import")?)
            }
        } else {
            None
        };
        let mut legacy = if candidate
            .file_name()
            .is_some_and(|name| name == DATABASE_NAME)
        {
            read_legacy_database(&candidate, !portable)?
        } else {
            read_legacy_store(&candidate, !portable)?
        };
        let mut pending_pairing_token = None;
        if !portable {
            if let Some(token) = legacy.pairing_token.take() {
                // Legacy migration is deliberately deferred until the
                // explicit frontend consent action. Database initialization
                // must never touch the OS credential store.
                pending_pairing_token = Some(token);
            }
        }
        if portable {
            // Sanitize before importing as well as sanitizing the legacy
            // source afterward. A crash between those two operations must
            // not leave raw transfer credentials in the portable database.
            sanitize_download_strings(&mut legacy.downloads)?;
        }
        if let Some(legacy_root) = candidate.parent() {
            let legacy_torrents_dir = legacy_root.join("torrents");
            let target_torrents_dir = app_data_dir.join("torrents");
            if std::fs::symlink_metadata(&legacy_torrents_dir)
                .is_ok_and(|meta| meta.file_type().is_dir())
            {
                if let Err(error) = std::fs::create_dir_all(&target_torrents_dir) {
                    log::warn!("could not create migrated torrents directory: {error}");
                } else if let Ok(entries) = std::fs::read_dir(&legacy_torrents_dir) {
                    for entry in entries.flatten() {
                        let src = entry.path();
                        if std::fs::symlink_metadata(&src)
                            .is_ok_and(|meta| meta.file_type().is_file())
                            && src.extension().and_then(|e| e.to_str()) == Some("torrent")
                        {
                            if let Some(name) = src.file_name() {
                                let dst = target_torrents_dir.join(name);
                                if !dst.exists() {
                                    let _ = std::fs::copy(&src, &dst);
                                }
                            }
                        }
                    }
                }
            }
            let legacy_usenet_dir = legacy_root.join("usenet");
            if std::fs::symlink_metadata(&legacy_usenet_dir)
                .is_ok_and(|meta| meta.file_type().is_dir())
            {
                let target_usenet_dir = app_data_dir.join("usenet");
                if let Err(error) = std::fs::create_dir_all(&target_usenet_dir) {
                    log::warn!("could not create migrated usenet directory: {error}");
                } else {
                    let legacy_usenet_settings = legacy_usenet_dir.join("settings.json");
                    if std::fs::symlink_metadata(&legacy_usenet_settings)
                        .is_ok_and(|meta| meta.file_type().is_file())
                    {
                        let dst = target_usenet_dir.join("settings.json");
                        if !dst.exists() {
                            let _ = std::fs::copy(&legacy_usenet_settings, &dst);
                        }
                    }
                    let legacy_jobs_dir = legacy_usenet_dir.join("jobs");
                    if std::fs::symlink_metadata(&legacy_jobs_dir)
                        .is_ok_and(|meta| meta.file_type().is_dir())
                    {
                        if let Ok(entries) = std::fs::read_dir(&legacy_jobs_dir) {
                            for entry in entries.flatten() {
                                let job_dir = entry.path();
                                if !std::fs::symlink_metadata(&job_dir)
                                    .is_ok_and(|meta| meta.file_type().is_dir())
                                {
                                    continue;
                                }
                                let src = job_dir.join("source.nzb");
                                if !std::fs::symlink_metadata(&src)
                                    .is_ok_and(|meta| meta.file_type().is_file())
                                {
                                    continue;
                                }
                                if let Some(job_id) = job_dir.file_name() {
                                    let dst_job_dir = target_usenet_dir.join("jobs").join(job_id);
                                    let dst = dst_job_dir.join("source.nzb");
                                    if !dst.exists() && std::fs::create_dir_all(&dst_job_dir).is_ok() {
                                        let _ = std::fs::copy(&src, &dst);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            // Rewrite legacy torrentPath pointers to the copied managed file inside app_data_dir/torrents.
            for raw_download in &mut legacy.downloads {
                if let Ok(mut value) = serde_json::from_str::<Value>(raw_download) {
                    if let Some(object) = value.as_object_mut() {
                        if let Some(old_path) = object.get("torrentPath").and_then(Value::as_str) {
                            let old = Path::new(old_path);
                            if let Some(file_name) = old.file_name() {
                                let candidate_new = target_torrents_dir.join(file_name);
                                if candidate_new.is_file() {
                                    object.insert(
                                        "torrentPath".to_string(),
                                        Value::String(candidate_new.to_string_lossy().to_string()),
                                    );
                                    if let Ok(rewritten) = serde_json::to_string(&value) {
                                        *raw_download = rewritten;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        merge_legacy_data(connection, legacy)?;
        if let Some(token) = pending_pairing_token {
            if load_pairing_token_from_settings(connection)?.is_none() {
                save_pairing_token_to_settings(connection, &token, true)?;
            }
        }
        if let Some(backup) = backup.as_deref() {
            sanitize_legacy_source(backup, !portable)?;
        }
        sanitize_legacy_source(&candidate, !portable)?;
        connection
            .execute(
                "INSERT INTO metadata (key, value) VALUES (?1, 'complete')
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![marker],
            )
            .map_err(|error| format!("failed to record legacy import: {error}"))?;
    }
    Ok(())
}

fn recover_downloads_from_migration_backup(
    connection: &mut Connection,
    app_data_dir: &Path,
    portable: bool,
) -> Result<(), String> {
    const RECOVERY_MARKER: &str = "migration-backup-recovered:schema-v3";
    if !table_exists(connection, "metadata")? {
        return Ok(());
    }
    let recovery_status = connection
        .query_row(
            "SELECT value FROM metadata WHERE key = ?1",
            params![RECOVERY_MARKER],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| format!("failed to read recovery status: {error}"))?;
    if !table_exists(connection, "downloads")? {
        return Ok(());
    }

    let current_downloads_count: i64 = connection
        .query_row("SELECT COUNT(*) FROM downloads", [], |row| row.get(0))
        .map_err(|error| format!("failed to count downloads for recovery: {error}"))?;

    let mut malformed_download_ids = std::collections::HashSet::new();
    {
        let mut statement = connection
            .prepare("SELECT id, data FROM downloads")
            .map_err(|error| format!("failed to inspect downloads for recovery: {error}"))?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| format!("failed to query downloads for recovery: {error}"))?;
        for row in rows {
            let (id, data) = row
                .map_err(|error| format!("failed to read download for recovery: {error}"))?;
            let valid_record = serde_json::from_str::<Value>(&data)
                .ok()
                .and_then(|value| value.get("id").and_then(Value::as_str).map(str::to_owned))
                .is_some_and(|stored_id| stored_id == id && !stored_id.is_empty());
            if !valid_record {
                malformed_download_ids.insert(id);
            }
        }
    }

    // A previous startup could have persisted a partial renderer snapshot:
    // the downloads table was replaced, but the native ownership registry was
    // deliberately retained. In that state an owned target is correctly
    // protected from replacement, yet its download row is invisible to the
    // renderer and the duplicate modal has no safe Replace action. Repair
    // only IDs with current durable evidence: ownership-backed missing rows,
    // nonterminal removal jobs, or an existing row whose persisted document
    // is malformed. They must not be covered by a completed removal job.
    // Never reconstruct an unknown ID from a backup without one of those
    // durable records.
    // A completed full recovery does not make the ownership registry
    // self-healing: a later stale renderer snapshot can still remove rows
    // while leaving native ownership intact. Any existing marker therefore
    // suppresses another unscoped full restore, but still permits this narrow
    // ownership-backed repair pass.
    let has_removal_jobs_table = table_exists(connection, "download_removal_jobs")?;
    let has_download_ownership_table = table_exists(connection, "download_ownership")?;
    let ownership_count: i64 = if has_download_ownership_table {
        connection
            .query_row("SELECT COUNT(*) FROM download_ownership", [], |row| {
                row.get(0)
            })
            .map_err(|error| format!("failed to count download ownership for recovery: {error}"))?
    } else {
        0
    };
    let mut tombstoned_removal_ids = std::collections::HashSet::new();
    let mut recoverable_removal_ids = std::collections::HashSet::new();
    if has_removal_jobs_table {
        let mut statement = connection
            .prepare("SELECT id, data FROM download_removal_jobs")
            .map_err(|error| format!("failed to read removal jobs for recovery: {error}"))?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| format!("failed to query removal jobs for recovery: {error}"))?;
        for row in rows {
            let (id, data) = row
                .map_err(|error| format!("failed to read removal job for recovery: {error}"))?;
            let nonterminal = serde_json::from_str::<Value>(&data)
                .ok()
                .and_then(|value| value.get("phase").and_then(Value::as_str).map(str::to_owned))
                .is_some_and(|phase| matches!(phase.as_str(), "pending" | "running" | "failed"));
            // Pending, running, and failed jobs retain recoverable download
            // intent. Completed jobs are the durable deletion tombstone. An
            // invalid or unknown phase remains protected conservatively.
            if nonterminal {
                recoverable_removal_ids.insert(id);
            } else {
                tombstoned_removal_ids.insert(id);
            }
        }
    }
    let orphan_recovery = current_downloads_count > 0
        || recovery_status.is_some()
        || ownership_count > 0
        || !malformed_download_ids.is_empty()
        || !recoverable_removal_ids.is_empty();
    let mut orphan_ids = std::collections::HashSet::new();
    if orphan_recovery && has_download_ownership_table {
        let query = "SELECT ownership.id
                     FROM download_ownership AS ownership
                     LEFT JOIN downloads AS downloads ON downloads.id = ownership.id
                     WHERE downloads.id IS NULL";
        let mut statement = connection
            .prepare(query)
            .map_err(|error| format!("failed to find orphaned download ownership: {error}"))?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| format!("failed to query orphaned download ownership: {error}"))?;
        for row in rows {
            let id = row
                .map_err(|error| format!("failed to read orphaned download ownership: {error}"))?;
            if !tombstoned_removal_ids.contains(&id) {
                orphan_ids.insert(id);
            }
        }
    }
    for id in malformed_download_ids {
        if !tombstoned_removal_ids.contains(&id) {
            orphan_ids.insert(id);
        }
    }
    for id in recoverable_removal_ids {
        let download_exists: bool = connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM downloads WHERE id = ?1)",
                [&id],
                |row| row.get(0),
            )
            .map_err(|error| format!("failed to check removal download for recovery: {error}"))?;
        if !download_exists {
            orphan_ids.insert(id);
        }
    }

    if orphan_recovery && orphan_ids.is_empty() {
        if current_downloads_count > 0 && recovery_status.is_none() {
            connection
                .execute(
                    "INSERT INTO metadata (key, value) VALUES (?1, 'skipped')
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![RECOVERY_MARKER],
                )
                .map_err(|error| format!("failed to record recovery status: {error}"))?;
        }
        return Ok(());
    }

    let backup_prefix = format!("{DATABASE_NAME}.backup-schema-v3-");
    let entries = fs::read_dir(app_data_dir)
        .map_err(|error| format!("failed to read app data directory for recovery: {error}"))?;
    let mut backup_candidates: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if let Some(file_name) = path.file_name().and_then(|n| n.to_str()) {
            if file_name.starts_with(&backup_prefix) {
                if let Ok(metadata) = fs::symlink_metadata(&path) {
                    if metadata.is_file() && !metadata.file_type().is_symlink() {
                        backup_candidates.push(path);
                    }
                }
            }
        }
    }
    backup_candidates.sort_by(|a, b| b.cmp(a));

    let mut processed_valid_candidate = false;
    let mut total_restored_count = 0;
    for candidate in backup_candidates {
        let Ok(backup_conn) = open_existing_database(&candidate) else {
            continue;
        };
        if !table_exists(&backup_conn, "downloads").unwrap_or(false) {
            continue;
        }
        let backup_count: i64 = backup_conn
            .query_row("SELECT COUNT(*) FROM downloads", [], |row| row.get(0))
            .unwrap_or(0);
        if backup_count == 0 {
            continue;
        }

        let Ok(mut backup_downloads) =
            query_string_column(&backup_conn, "SELECT data FROM downloads ORDER BY rowid")
        else {
            log::warn!(
                "Failed to read downloads from migration backup candidate '{}'",
                candidate.display()
            );
            continue;
        };
        if !backup_downloads.iter().any(|data| {
            serde_json::from_str::<Value>(data)
                .ok()
                .and_then(|value| value.get("id").and_then(Value::as_str).map(str::to_owned))
                .is_some_and(|id| !id.is_empty())
        }) {
            log::warn!(
                "Migration backup candidate '{}' contains no valid download records",
                candidate.display()
            );
            continue;
        }
        if portable {
            if let Err(error) = sanitize_download_strings(&mut backup_downloads) {
                log::warn!(
                    "Failed to sanitize migration backup downloads from '{}': {error}",
                    candidate.display()
                );
                continue;
            }
        }

        let transaction = connection
            .transaction()
            .map_err(|error| format!("failed to begin recovery transaction: {error}"))?;

        let mut restored_ids = std::collections::HashSet::new();
        let mut restored_queue_ids = std::collections::HashSet::new();
        let mut restored_count = 0;
        for data in &backup_downloads {
            let Ok(value) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            let Some(id) = value
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
            else {
                continue;
            };
            if tombstoned_removal_ids.contains(id) {
                continue;
            }
            if orphan_recovery && !orphan_ids.contains(id) {
                continue;
            }

            let status = value
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("completed");
            let queue_id = value.get("queueId").and_then(Value::as_str);
            let upsert = if orphan_recovery && orphan_ids.contains(id) {
                "INSERT INTO downloads (id, status, queue_id, data) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(id) DO UPDATE SET status = excluded.status,
                     queue_id = excluded.queue_id, data = excluded.data"
            } else {
                "INSERT INTO downloads (id, status, queue_id, data) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(id) DO NOTHING"
            };
            let inserted = transaction
                .execute(upsert, params![id, status, queue_id, data])
                .map_err(|error| format!("failed to restore download '{id}': {error}"))?;
            if inserted > 0 {
                restored_ids.insert(id.to_string());
                if let Some(queue_id) = queue_id {
                    restored_queue_ids.insert(queue_id.to_string());
                }
                restored_count += 1;
            }
        }

        if table_exists(&backup_conn, "download_ownership").unwrap_or(false)
            && table_exists(&transaction, "download_ownership").unwrap_or(false)
        {
            if let Ok(mut stmt) = backup_conn.prepare("SELECT id, primary_path FROM download_ownership") {
                if let Ok(rows) = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))) {
                    for (id, primary_path) in rows.flatten() {
                        if restored_ids.contains(&id) {
                            let _ = transaction.execute(
                                "INSERT INTO download_ownership (id, primary_path) VALUES (?1, ?2) ON CONFLICT(id) DO NOTHING",
                                params![id, primary_path],
                            );
                        }
                    }
                }
            }
        }
        if table_exists(&backup_conn, "download_owned_paths").unwrap_or(false)
            && table_exists(&transaction, "download_owned_paths").unwrap_or(false)
        {
            if let Ok(mut stmt) = backup_conn.prepare("SELECT id, paths FROM download_owned_paths") {
                if let Ok(rows) = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))) {
                    for (id, paths) in rows.flatten() {
                        if restored_ids.contains(&id) {
                            let _ = transaction.execute(
                                "INSERT INTO download_owned_paths (id, paths) VALUES (?1, ?2) ON CONFLICT(id) DO NOTHING",
                                params![id, paths],
                            );
                        }
                    }
                }
            }
        }
        if table_exists(&backup_conn, "download_removal_paths").unwrap_or(false)
            && table_exists(&transaction, "download_removal_paths").unwrap_or(false)
        {
            if let Ok(mut stmt) = backup_conn.prepare("SELECT id, paths FROM download_removal_paths") {
                if let Ok(rows) = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))) {
                    for (id, paths) in rows.flatten() {
                        if restored_ids.contains(&id) {
                            let _ = transaction.execute(
                                "INSERT INTO download_removal_paths (id, paths) VALUES (?1, ?2) ON CONFLICT(id) DO NOTHING",
                                params![id, paths],
                            );
                        }
                    }
                }
            }
        }
        if table_exists(&backup_conn, "queues").unwrap_or(false)
            && table_exists(&transaction, "queues").unwrap_or(false)
        {
            if let Ok(mut stmt) = backup_conn.prepare("SELECT id, data FROM queues") {
                if let Ok(rows) = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))) {
                    for (id, data) in rows.flatten() {
                        if !orphan_recovery || restored_queue_ids.contains(&id) {
                            let _ = transaction.execute(
                                "INSERT INTO queues (id, data) VALUES (?1, ?2) ON CONFLICT(id) DO NOTHING",
                                params![id, data],
                            );
                        }
                    }
                }
            }
        }

        if !orphan_recovery {
            transaction
                .execute(
                    "INSERT INTO metadata (key, value) VALUES (?1, 'complete')
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![RECOVERY_MARKER],
                )
                .map_err(|error| format!("failed to record recovery completion: {error}"))?;
        }

        transaction
            .commit()
            .map_err(|error| format!("failed to commit recovery: {error}"))?;

        processed_valid_candidate = true;
        total_restored_count += restored_count;
        if orphan_recovery {
            for id in restored_ids {
                orphan_ids.remove(&id);
            }
            if orphan_ids.is_empty() {
                break;
            }
        } else {
            log::info!(
                "Restored {restored_count} download(s) from migration backup '{}'",
                candidate.display()
            );
            break;
        }
    }

    if orphan_recovery && processed_valid_candidate {
        if orphan_ids.is_empty() {
            connection
                .execute(
                    "INSERT INTO metadata (key, value) VALUES (?1, 'complete')
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![RECOVERY_MARKER],
                )
                .map_err(|error| format!("failed to record recovery completion: {error}"))?;
            log::info!(
                "Reconciled {total_restored_count} orphaned download(s) from migration backups"
            );
        } else {
            log::warn!(
                "Could not reconcile {} orphaned download(s) from migration backups",
                orphan_ids.len()
            );
        }
    }

    Ok(())
}

fn sanitize_legacy_source(path: &Path, remove_pairing_token: bool) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err(format!(
                "legacy persistence source is a symbolic link: '{}'",
                path.display()
            ));
        }
        Ok(metadata) if !metadata.is_file() => {
            return Err(format!(
                "legacy persistence source is not a regular file: '{}'",
                path.display()
            ));
        }
        Ok(_) => {}
        Err(error) => {
            return Err(format!(
                "failed to inspect legacy persistence source '{}': {error}",
                path.display()
            ));
        }
    }
    if is_database_path(path) {
        let mut connection = open_existing_database(path).map_err(|error| {
            format!(
                "failed to open legacy database '{}' for sanitization: {error}",
                path.display()
            )
        })?;
        if remove_pairing_token && table_exists(&connection, "settings")? {
            if let Some(settings) = connection
                .query_row("SELECT data FROM settings WHERE id = 1", [], |row| {
                    row.get::<_, String>(0)
                })
                .optional()
                .map_err(|error| format!("failed to read legacy settings for sanitization: {error}"))?
            {
                let sanitized = strip_pairing_token_from_settings(&settings)?;
                connection
                    .execute(
                        "UPDATE settings SET data = ?1 WHERE id = 1",
                        params![sanitized],
                    )
                    .map_err(|error| format!("failed to sanitize legacy settings: {error}"))?;
            }
        }
        if table_exists(&connection, "downloads")? {
            sanitize_persisted_downloads(&mut connection)?;
        }
        return Ok(());
    }

    let text = fs::read_to_string(path).map_err(|error| {
        format!(
            "failed to read legacy store '{}' for sanitization: {error}",
            path.display()
        )
    })?;
    let mut document: Value = serde_json::from_str(&text).map_err(|error| {
        format!(
            "failed to decode legacy store '{}' for sanitization: {error}",
            path.display()
        )
    })?;
    if remove_pairing_token {
        if let Some(settings) = document.get_mut("settings") {
            let was_string = settings.is_string();
            let (sanitized, _, _) = sanitize_settings_value(settings, true)?;
            *settings = if was_string {
                Value::String(sanitized)
            } else {
                serde_json::from_str(&sanitized).map_err(|error| {
                    format!("failed to decode sanitized legacy settings: {error}")
                })?
            };
        }
    }
    if let Some(downloads) = document
        .get_mut("download_queue")
        .and_then(Value::as_array_mut)
    {
        for download in downloads {
            remove_persisted_transfer_secrets(download);
        }
    }
    write_sanitized_legacy_store(path, &text, &document)
}

fn write_sanitized_legacy_store(
    path: &Path,
    original: &str,
    document: &Value,
) -> Result<(), String> {
    let sanitized = serde_json::to_string(&document).map_err(|error| {
        format!(
            "failed to encode legacy store '{}' for sanitization: {error}",
            path.display()
        )
    })?;
    if sanitized == original {
        return Ok(());
    }

    let parent = path
        .parent()
        .ok_or_else(|| format!("legacy store path has no parent: '{}'", path.display()))?;
    use std::io::Write;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|error| {
        format!(
            "failed to create temporary sanitized legacy store beside '{}': {error}",
            path.display()
        )
    })?;
    temporary
        .write_all(sanitized.as_bytes())
        .and_then(|_| temporary.flush())
        .map_err(|error| {
            format!(
                "failed to write temporary sanitized legacy store beside '{}': {error}",
                path.display()
            )
        })?;
    temporary.as_file().sync_all().map_err(|error| {
        format!(
            "failed to synchronize temporary sanitized legacy store beside '{}': {error}",
            path.display()
        )
    })?;
    temporary.persist(path).map_err(|error| {
        format!(
            "failed to replace legacy store '{}' without losing the original: {}",
            path.display(), error.error
        )
    })?;
    #[cfg(unix)]
    fs::File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|error| {
            format!(
                "failed to synchronize legacy store directory '{}': {error}",
                parent.display()
            )
        })?;
    Ok(())
}

fn merge_legacy_data(connection: &mut Connection, legacy: LegacyData) -> Result<(), String> {
    let transaction = connection
        .transaction()
        .map_err(|error| format!("failed to begin legacy import: {error}"))?;

    let has_settings = transaction
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM settings WHERE id = 1)",
            [],
            |row| row.get::<_, bool>(0),
        )
        .map_err(|error| format!("failed to inspect persisted settings: {error}"))?;
    if !has_settings {
        if let Some(settings) = legacy.settings {
            save_settings_tx(&transaction, &settings)?;
        }
    }

    let download_count: i64 = transaction
        .query_row("SELECT COUNT(*) FROM downloads", [], |row| row.get(0))
        .map_err(|error| format!("failed to inspect persisted downloads: {error}"))?;
    if download_count == 0 {
        replace_downloads_tx(&transaction, &legacy.downloads)?;
    }

    let queue_count: i64 = transaction
        .query_row("SELECT COUNT(*) FROM queues", [], |row| row.get(0))
        .map_err(|error| format!("failed to inspect persisted queues: {error}"))?;
    if queue_count == 0 {
        replace_queues_tx(&transaction, &legacy.queues)?;
    }

    if let Some(groups_json) = legacy.download_groups {
        let has_groups: bool = transaction
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM metadata WHERE key = 'download_groups')",
                [],
                |row| row.get(0),
            )
            .map_err(|error| format!("failed to inspect persisted download groups: {error}"))?;
        if !has_groups {
            transaction
                .execute(
                    "INSERT INTO metadata (key, value) VALUES ('download_groups', ?1)",
                    params![groups_json],
                )
                .map_err(|error| format!("failed to import download groups: {error}"))?;
        }
    }

    for (id, primary_path) in legacy.ownership {
        transaction
            .execute(
                "INSERT OR IGNORE INTO download_ownership (id, primary_path) VALUES (?1, ?2)",
                params![id, primary_path],
            )
            .map_err(|error| format!("failed to import download ownership: {error}"))?;
    }

    for (id, paths) in legacy.owned_paths {
        transaction
            .execute(
                "INSERT OR IGNORE INTO download_owned_paths (id, paths) VALUES (?1, ?2)",
                params![id, paths],
            )
            .map_err(|error| format!("failed to import download owned paths: {error}"))?;
    }

    transaction
        .commit()
        .map_err(|error| format!("failed to commit legacy import: {error}"))?;

    Ok(())
}

fn read_legacy_store(path: &Path, force_migrate: bool) -> Result<LegacyData, String> {
    let text = fs::read_to_string(path)
        .map_err(|error| format!("failed to read legacy store '{}': {error}", path.display()))?;
    let document: Value = serde_json::from_str(&text).map_err(|error| {
        format!(
            "failed to decode legacy store '{}': {error}",
            path.display()
        )
    })?;

    let mut data = LegacyData::default();
    if let Some(settings) = document.get("settings") {
        let (sanitized, token, _) = sanitize_settings_value(settings, force_migrate)?;
        data.settings = Some(sanitized);
        data.pairing_token = token;
    }
    data.downloads = json_array_as_strings(document.get("download_queue"))?;
    data.queues = json_array_as_strings(document.get("queues"))?;
    data.ownership = document
        .get("download_ownership")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|record| {
            Some((
                record.get("id")?.as_str()?.to_string(),
                record.get("primaryPath")?.as_str()?.to_string(),
            ))
        })
        .collect();
    Ok(data)
}

fn read_legacy_database(path: &Path, force_migrate: bool) -> Result<LegacyData, String> {
    let connection = open_existing_database(path).map_err(|error| {
        format!(
            "failed to open legacy database '{}': {error}",
            path.display()
        )
    })?;
    let mut data = LegacyData::default();

    if table_exists(&connection, "settings")? {
        if let Some(settings) = connection
            .query_row("SELECT data FROM settings WHERE id = 1", [], |row| {
                row.get::<_, String>(0)
            })
            .optional()
            .map_err(|error| format!("failed to read legacy settings: {error}"))?
        {
            let (sanitized, token, _) = sanitize_settings_text(&settings, force_migrate)?;
            data.settings = Some(sanitized);
            data.pairing_token = token;
        }
    }
    if table_exists(&connection, "downloads")? {
        data.downloads = query_string_column(&connection, "SELECT data FROM downloads")?;
    }
    if table_exists(&connection, "queues")? {
        data.queues = query_string_column(&connection, "SELECT data FROM queues")?;
    }
    if table_exists(&connection, "metadata")? {
        data.download_groups = connection
            .query_row(
                "SELECT value FROM metadata WHERE key = 'download_groups'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| format!("failed to read legacy download groups: {error}"))?;
    }
    if table_exists(&connection, "download_ownership")? {
        let mut statement = connection
            .prepare("SELECT id, primary_path FROM download_ownership")
            .map_err(|error| format!("failed to prepare legacy ownership query: {error}"))?;
        let rows = statement
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|error| format!("failed to read legacy ownership: {error}"))?;
        for row in rows {
            data.ownership
                .push(row.map_err(|error| format!("failed to decode legacy ownership: {error}"))?);
        }
    }
    if table_exists(&connection, "download_owned_paths")? {
        let mut statement = connection
            .prepare("SELECT id, paths FROM download_owned_paths")
            .map_err(|error| format!("failed to prepare legacy owned paths query: {error}"))?;
        let rows = statement
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|error| format!("failed to read legacy owned paths: {error}"))?;
        for row in rows {
            data.owned_paths
                .push(row.map_err(|error| format!("failed to decode legacy owned paths: {error}"))?);
        }
    }
    Ok(data)
}

fn sanitize_settings_value(
    value: &Value,
    force_migrate: bool,
) -> Result<(String, Option<String>, bool), String> {
    match value {
        Value::String(text) => sanitize_settings_text(text, force_migrate),
        _ => sanitize_settings_document(value.clone(), force_migrate),
    }
}

fn sanitize_settings_text(
    text: &str,
    force_migrate: bool,
) -> Result<(String, Option<String>, bool), String> {
    let document: Value = serde_json::from_str(text)
        .map_err(|error| format!("failed to decode persisted settings: {error}"))?;
    sanitize_settings_document(document, force_migrate)
}

fn sanitize_settings_document(
    mut document: Value,
    force_migrate: bool,
) -> Result<(String, Option<String>, bool), String> {
    let state_value = if document.get("state").is_some() {
        document
            .get_mut("state")
            .ok_or_else(|| "persisted settings state is missing".to_string())?
    } else {
        &mut document
    };
    let state = state_value
        .as_object_mut()
        .ok_or_else(|| "persisted settings state must be an object".to_string())?;

    let keychain_granted = state
        .get("keychainAccessGranted")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let should_migrate = force_migrate || keychain_granted;

    let token = if should_migrate {
        state
            .remove("extensionPairingToken")
            .and_then(|value| value.as_str().map(str::to_string))
    } else {
        None
    };

    let serialized = serde_json::to_string(&document)
        .map_err(|error| format!("failed to encode persisted settings: {error}"))?;
    Ok((serialized, token, keychain_granted))
}

fn json_array_as_strings(value: Option<&Value>) -> Result<Vec<String>, String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| {
                    serde_json::to_string(item)
                        .map_err(|error| format!("failed to encode legacy item: {error}"))
                })
                .collect()
        })
        .unwrap_or_else(|| Ok(Vec::new()))
}

fn query_string_column(connection: &Connection, query: &str) -> Result<Vec<String>, String> {
    let mut statement = connection
        .prepare(query)
        .map_err(|error| format!("failed to prepare legacy query: {error}"))?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| format!("failed to query legacy data: {error}"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("failed to read legacy data: {error}"))
}

fn backup_file(path: &Path, reason: &str) -> Result<PathBuf, String> {
    let source_metadata = fs::symlink_metadata(path).map_err(|error| {
        format!(
            "failed to inspect persistence file '{}': {error}",
            path.display()
        )
    })?;
    if source_metadata.file_type().is_symlink() || !source_metadata.is_file() {
        return Err(format!(
            "persistence backup source is not a regular file: '{}'",
            path.display()
        ));
    }
    let timestamp = jiff::Timestamp::now().strftime("%Y%m%dT%H%M%SZ");
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| format!("invalid persistence file path '{}'", path.display()))?;
    let backup_prefix = format!("{file_name}.backup-{reason}-");
    if let Some(existing) = path.parent().and_then(|parent| {
        fs::read_dir(parent).ok()?.flatten().find_map(|entry| {
            entry.file_type().ok().filter(|kind| kind.is_file())?;
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(&backup_prefix)
                .then_some(entry.path())
        })
    }) {
        return Ok(existing);
    }
    let backup_path = path.with_file_name(format!(
        "{file_name}.backup-{reason}-{timestamp}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let result = (|| {
        use std::io::{copy, BufReader};

        let source = fs::File::open(path).map_err(|error| {
            format!(
                "failed to open persistence file '{}' for backup: {error}",
                path.display()
            )
        })?;
        let mut source = BufReader::new(source);
        let destination = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&backup_path)
            .map_err(|error| {
                format!(
                    "failed to create persistence backup '{}': {error}",
                    backup_path.display()
                )
            })?;
        let mut destination = destination;
        copy(&mut source, &mut destination).map_err(|error| {
            format!(
                "failed to back up persistence file '{}' to '{}': {error}",
                path.display(),
                backup_path.display()
            )
        })?;
        destination.sync_all().map_err(|error| {
            format!(
                "failed to synchronize persistence backup '{}': {error}",
                backup_path.display()
            )
        })?;
        Ok::<(), String>(())
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&backup_path);
        return Err(error);
    }
    Ok(backup_path)
}

fn backup_database(connection: &Connection, path: &Path, reason: &str) -> Result<PathBuf, String> {
    let timestamp = jiff::Timestamp::now().strftime("%Y%m%dT%H%M%SZ");
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| format!("invalid database path '{}'", path.display()))?;
    let raw_backup_path = path.with_file_name(format!(
        "{file_name}.backup-{reason}-{timestamp}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let backup_path = resolve_database_open_path(&raw_backup_path).map_err(|error| {
        format!(
            "failed to resolve backup database path '{}': {error}",
            raw_backup_path.display()
        )
    })?;
    let parent = backup_path.parent().ok_or_else(|| "invalid database backup directory".to_string())?;
    let temporary = tempfile::tempdir_in(parent)
        .map_err(|error| format!("failed to stage database backup: {error}"))?;
    let staged_path = temporary.path().join("backup.sqlite");
    connection
        .execute("VACUUM INTO ?1", params![staged_path.to_string_lossy()])
        .map_err(|error| {
            format!(
                "failed to back up database '{}' to '{}': {error}",
                path.display(),
                backup_path.display()
            )
        })?;
    fs::File::options().write(true).open(&staged_path)
        .and_then(|file| file.sync_all())
        .and_then(|()| fs::rename(&staged_path, &backup_path))
        .map_err(|error| format!("failed to finalize database backup: {error}"))?;
    #[cfg(unix)]
    fs::File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|error| format!("failed to sync database backup directory: {error}"))?;
    Ok(backup_path)
}

fn table_exists(connection: &Connection, table: &str) -> Result<bool, String> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
            params![table],
            |row| row.get(0),
        )
        .map_err(|error| format!("failed to inspect database table '{table}': {error}"))
}

fn metadata_exists(connection: &Connection, key: &str) -> Result<bool, String> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM metadata WHERE key = ?1)",
            params![key],
            |row| row.get(0),
        )
        .map_err(|error| format!("failed to inspect migration metadata: {error}"))
}

fn column_is_not_null(connection: &Connection, table: &str, column: &str) -> Result<bool, String> {
    let mut statement = connection
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|error| format!("failed to inspect table '{table}': {error}"))?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(1)?, row.get::<_, bool>(3)?))
        })
        .map_err(|error| format!("failed to inspect table '{table}': {error}"))?;
    for row in rows {
        let (name, not_null) =
            row.map_err(|error| format!("failed to inspect table '{table}': {error}"))?;
        if name == column {
            return Ok(not_null);
        }
    }
    Ok(false)
}

pub fn load_settings(connection: &Connection) -> Result<Option<String>, String> {
    connection
        .query_row("SELECT data FROM settings WHERE id = 1", [], |row| {
            row.get(0)
        })
        .optional()
        .map_err(|error| format!("failed to load settings: {error}"))
}

pub fn save_settings(connection: &Connection, data: &str) -> Result<(), String> {
    connection
        .execute(
            "INSERT INTO settings (id, data) VALUES (1, ?1)
             ON CONFLICT(id) DO UPDATE SET data = excluded.data",
            params![data],
        )
        .map_err(|error| format!("failed to save settings: {error}"))?;
    Ok(())
}

fn settings_state_mut(
    document: &mut Value,
) -> Result<&mut serde_json::Map<String, Value>, String> {
    if document.get("state").is_some() {
        document
            .get_mut("state")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| "persisted settings state must be an object".to_string())
    } else {
        document
            .as_object_mut()
            .ok_or_else(|| "persisted settings must be an object".to_string())
    }
}

fn add_site_login_to_settings(
    data: &str,
    id: &str,
    url_pattern: &str,
    username: &str,
) -> Result<String, String> {
    let mut document: Value = serde_json::from_str(data)
        .map_err(|error| format!("failed to decode settings: {error}"))?;
    let state = settings_state_mut(&mut document)?;
    let logins = state
        .entry("siteLogins")
        .or_insert_with(|| Value::Array(Vec::new()));
    let logins = logins
        .as_array_mut()
        .ok_or_else(|| "persisted site logins must be an array".to_string())?;
    if logins.iter().any(|login| {
        login
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(|existing_id| existing_id == id)
    }) {
        return Err("site login already exists".to_string());
    }
    logins.push(serde_json::json!({
        "id": id,
        "urlPattern": url_pattern,
        "username": username,
    }));
    serde_json::to_string(&document)
        .map_err(|error| format!("failed to encode settings: {error}"))
}

fn remove_site_login_from_settings(
    data: &str,
    id: &str,
) -> Result<(String, bool), String> {
    let mut document: Value = serde_json::from_str(data)
        .map_err(|error| format!("failed to decode settings: {error}"))?;
    let state = settings_state_mut(&mut document)?;
    let Some(logins) = state.get_mut("siteLogins") else {
        return Ok((data.to_string(), false));
    };
    let logins = logins
        .as_array_mut()
        .ok_or_else(|| "persisted site logins must be an array".to_string())?;
    let original_len = logins.len();
    logins.retain(|login| {
        login
            .get("id")
            .and_then(Value::as_str)
            .is_none_or(|existing_id| existing_id != id)
    });
    if logins.len() == original_len {
        return Ok((data.to_string(), false));
    }
    let updated = serde_json::to_string(&document)
        .map_err(|error| format!("failed to encode settings: {error}"))?;
    Ok((updated, true))
}

fn validate_site_login_id(id: &str) -> Result<&str, String> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed != id
        || trimmed == PAIRING_TOKEN_KEYCHAIN_ID
    {
        return Err("invalid site login identifier".to_string());
    }
    Ok(trimmed)
}

fn validate_site_login_input(
    id: &str,
    url_pattern: &str,
    username: &str,
    password: &str,
) -> Result<(), String> {
    validate_site_login_id(id)?;
    if url_pattern.trim().is_empty() || url_pattern.chars().any(char::is_whitespace) {
        return Err("site login URL pattern must be non-empty and contain no whitespace".to_string());
    }
    if username.trim().is_empty() {
        return Err("site login username must be non-empty".to_string());
    }
    if password.is_empty() {
        return Err("site login password must be non-empty".to_string());
    }
    Ok(())
}

pub fn save_site_login(
    connection: &Connection,
    id: &str,
    url_pattern: &str,
    username: &str,
    password: &str,
) -> Result<(), String> {
    validate_site_login_input(id, url_pattern, username, password)?;
    let id = validate_site_login_id(id)?;
    let _keyring_guard = lock_keyring_operations()?;
    let original = load_settings(connection)?.unwrap_or_else(|| {
        // A first-run standard-mode install can grant keychain access before
        // any frontend setting has been persisted. Start with a valid
        // Zustand envelope so the first site login is not rejected.
        serde_json::json!({ "state": {}, "version": 3 }).to_string()
    });
    if get_keychain_password_if_present_unlocked(id)?.is_some() {
        return Err("a credential already exists for this site login".to_string());
    }
    let updated = add_site_login_to_settings(&original, id, url_pattern, username)?;

    // Persist metadata before creating the secret. If the credential-store
    // write fails, restore the exact previous settings document so a failed
    // add cannot leave an orphaned keychain entry or a visible login row.
    save_settings(connection, &updated)?;
    if let Err(error) = set_keychain_password_unlocked(id, password) {
        let keychain_rollback = delete_keychain_password_unlocked(id);
        let settings_rollback = save_settings(connection, &original);
        if let Err(rollback_error) = keychain_rollback {
            return Err(format!(
                "failed to save site login credential: {error}; credential rollback also failed: {rollback_error}"
            ));
        }
        if let Err(rollback_error) = settings_rollback {
            return Err(format!(
                "failed to save site login credential: {error}; settings rollback also failed: {rollback_error}"
            ));
        }
        return Err(format!("failed to save site login credential: {error}"));
    }
    Ok(())
}

pub fn delete_site_login(connection: &Connection, id: &str) -> Result<(), String> {
    let id = validate_site_login_id(id)?;
    let _keyring_guard = lock_keyring_operations()?;
    let Some(original) = load_settings(connection)? else {
        return Err("settings are not persisted yet".to_string());
    };
    let (updated, removed) = remove_site_login_from_settings(&original, id)?;
    if !removed {
        return Err("site login was not found".to_string());
    }
    let _existing_password = get_keychain_password_if_present_unlocked(id)?;

    // Remove the metadata first only after the keychain has been checked. If
    // deleting the secret fails, restore the metadata so the UI cannot lose a
    // credential that still exists.
    save_settings(connection, &updated)?;
    if let Err(error) = delete_keychain_password_unlocked(id) {
        if matches!(
            get_keychain_password_if_present_unlocked(id),
            Ok(None)
        ) {
            return Ok(());
        }
        if let Err(rollback_error) = save_settings(connection, &original) {
            return Err(format!(
                "failed to delete site login credential: {error}; settings rollback also failed: {rollback_error}"
            ));
        }
        return Err(format!("failed to delete site login credential: {error}"));
    }

    Ok(())
}

fn save_settings_tx(transaction: &Transaction<'_>, data: &str) -> Result<(), String> {
    transaction
        .execute(
            "INSERT INTO settings (id, data) VALUES (1, ?1)
             ON CONFLICT(id) DO UPDATE SET data = excluded.data",
            params![data],
        )
        .map_err(|error| format!("failed to import settings: {error}"))?;
    Ok(())
}

pub fn load_downloads(connection: &Connection) -> Result<Vec<String>, String> {
    query_string_column(connection, "SELECT data FROM downloads ORDER BY rowid")
}

/// Narrow startup query for Torrent metadata retention so non-Torrent HTTP
/// rows are not deserialized during cold startup.
pub fn load_torrent_download_records(connection: &Connection) -> Result<Vec<String>, String> {
    query_string_column(
        connection,
        "SELECT data FROM downloads \
         WHERE data LIKE '%\"isTorrent\"%' \
            OR data LIKE '%\"torrentPath\"%' \
            OR data LIKE '%\"torrentInfoHash\"%' \
            OR data LIKE '%magnet:%' \
         ORDER BY rowid",
    )
}

/// Confirm that both the indexed status and the canonical download document
/// durably describe a terminal completion. This is used only when the
/// shutdown journal could not commit and a final frontend flush is the
/// recovery path.
pub fn is_download_durably_completed(connection: &Connection, id: &str) -> Result<bool, String> {
    let row = connection
        .query_row(
            "SELECT status, data FROM downloads WHERE id = ?1",
            params![id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|error| format!("failed to verify completed download '{id}': {error}"))?;
    let Some((indexed_status, data)) = row else {
        return Ok(false);
    };
    let document: Value = serde_json::from_str(&data)
        .map_err(|error| format!("persisted download '{id}' is malformed: {error}"))?;
    let document_id = required_string(&document, "id")?;
    let document_status = required_string(&document, "status")?;
    Ok(document_id == id && indexed_status == "completed" && document_status == "completed")
}

/// Persist a native completion observed while Firelink is shutting down.
///
/// The frontend owns full download snapshots, so this journal is deliberately
/// separate: a late or failed frontend flush cannot overwrite the terminal
/// fact. Startup applies it to the matching durable row before interrupted
/// active rows are normalized for requeue.
pub fn record_shutdown_terminal(
    connection: &mut Connection,
    id: &str,
    lifecycle_generation: u64,
) -> Result<(), String> {
    if id.trim().is_empty() {
        return Err("shutdown completion journal requires a download id".to_string());
    }
    let transaction = connection
        .transaction()
        .map_err(|error| format!("failed to begin shutdown completion journal: {error}"))?;
    let previous = transaction
        .query_row(
            "SELECT lifecycle_generation FROM shutdown_terminal_journal WHERE id = ?1",
            params![id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| format!("failed to read shutdown completion journal: {error}"))?;
    if let Some(previous) = previous {
        let previous_generation = previous.parse::<u64>().map_err(|_| {
            "shutdown completion journal contains an invalid lifecycle generation".to_string()
        })?;
        if previous_generation > lifecycle_generation {
            transaction
                .rollback()
                .map_err(|error| format!("failed to keep newer shutdown completion: {error}"))?;
            return Ok(());
        }
    }
    transaction
        .execute(
            "INSERT INTO shutdown_terminal_journal (id, lifecycle_generation)
             VALUES (?1, ?2)
             ON CONFLICT(id) DO UPDATE SET lifecycle_generation = excluded.lifecycle_generation",
            params![id, lifecycle_generation.to_string()],
        )
        .map_err(|error| format!("failed to record shutdown completion: {error}"))?;
    transaction
        .commit()
        .map_err(|error| format!("failed to commit shutdown completion journal: {error}"))
}

pub fn clear_shutdown_terminal(
    connection: &mut Connection,
    id: &str,
) -> Result<(), String> {
    let transaction = connection
        .transaction()
        .map_err(|error| format!("failed to begin shutdown completion invalidation: {error}"))?;
    transaction
        .execute("DELETE FROM shutdown_terminal_journal WHERE id = ?1", params![id])
        .map_err(|error| format!("failed to invalidate shutdown completion for '{id}': {error}"))?;
    transaction
        .commit()
        .map_err(|error| format!("failed to commit shutdown completion invalidation: {error}"))
}

fn recover_shutdown_terminal_journal(connection: &mut Connection) -> Result<usize, String> {
    let transaction = connection
        .transaction()
        .map_err(|error| format!("failed to begin shutdown completion recovery: {error}"))?;
    let entries = {
        let mut statement = transaction
            .prepare("SELECT id, lifecycle_generation FROM shutdown_terminal_journal ORDER BY id")
            .map_err(|error| format!("failed to read shutdown completion journal: {error}"))?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| format!("failed to query shutdown completion journal: {error}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| format!("failed to collect shutdown completion journal: {error}"))?
    };

    let mut recovered = 0;
    for (id, generation) in entries {
        generation.parse::<u64>().map_err(|_| {
            format!("shutdown completion journal for '{id}' has an invalid lifecycle generation")
        })?;
        let persisted = transaction
            .query_row(
                "SELECT status, data FROM downloads WHERE id = ?1",
                params![id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(|error| format!("failed to load shutdown-completed download '{id}': {error}"))?;
        let Some((indexed_status, data)) = persisted else {
            // A later user removal is authoritative. The journal is still
            // consumed atomically so a deleted row cannot be resurrected.
            continue;
        };
        let mut value: Value = serde_json::from_str(&data)
            .map_err(|error| format!("persisted download '{id}' is malformed: {error}"))?;
        if required_string(&value, "id")? != id {
            return Err(format!("persisted download '{id}' has mismatched document id"));
        }
        let document_status = required_string(&value, "status")?;
        if document_status != indexed_status {
            return Err(format!("persisted download '{id}' has mismatched indexed status"));
        }
        if document_status == "completed" {
            continue;
        }
        let object = value
            .as_object_mut()
            .ok_or_else(|| format!("persisted download '{id}' is not an object"))?;
        object.insert("status".to_string(), Value::String("completed".to_string()));
        object.insert("fraction".to_string(), serde_json::json!(1.0));
        object.insert("speed".to_string(), Value::String("0 B/s".to_string()));
        object.insert("eta".to_string(), Value::String("-".to_string()));
        if let Some(total_bytes) = object
            .get("totalBytes")
            .filter(|value| value.as_f64().is_some_and(|n| n.is_finite() && n > 0.0))
            .cloned()
        {
            object.insert("downloadedBytes".to_string(), total_bytes);
        }
        object.remove("lastError");
        object.remove("lastErrorKind");
        let data = serde_json::to_string(&value)
            .map_err(|error| format!("failed to encode recovered completion '{id}': {error}"))?;
        let changed = transaction
            .execute(
                "UPDATE downloads SET status = 'completed', data = ?1 WHERE id = ?2",
                params![data, id],
            )
            .map_err(|error| format!("failed to recover shutdown completion '{id}': {error}"))?;
        if changed != 1 {
            return Err(format!("persisted download '{id}' changed during recovery"));
        }
        recovered += 1;
    }

    transaction
        .execute("DELETE FROM shutdown_terminal_journal", [])
        .map_err(|error| format!("failed to clear recovered shutdown completions: {error}"))?;
    transaction
        .commit()
        .map_err(|error| format!("failed to commit shutdown completion recovery: {error}"))?;
    Ok(recovered)
}

pub fn replace_downloads(
    connection: &mut Connection,
    data: &str,
    portable: bool,
) -> Result<(), String> {
    let strings = prepare_download_strings(data, portable)?;
    let transaction = connection
        .transaction()
        .map_err(|error| format!("failed to begin download save: {error}"))?;
    replace_downloads_tx(&transaction, &strings)?;
    transaction
        .commit()
        .map_err(|error| format!("failed to commit download save: {error}"))
}

#[cfg(test)]
fn replace_downloads_and_queues(
    connection: &mut Connection,
    downloads_data: &str,
    queues_data: &str,
    portable: bool,
) -> Result<(), String> {
    replace_download_state(connection, downloads_data, queues_data, None, portable)
}

pub fn load_download_groups(connection: &Connection) -> Result<Vec<DownloadGroup>, String> {
    let data: Option<String> = connection
        .query_row(
            "SELECT value FROM metadata WHERE key = 'download_groups'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| format!("failed to load download groups: {error}"))?;
    let Some(data) = data else { return Ok(Vec::new()) };
    let Ok(entries) = serde_json::from_str::<Vec<Value>>(&data) else {
        log::warn!("Ignoring malformed download group metadata");
        return Ok(Vec::new());
    };
    let mut groups = Vec::new();
    let mut ids = HashSet::new();
    for entry in entries {
        match serde_json::from_value::<DownloadGroup>(entry) {
            Ok(group) if group.is_valid() && ids.insert(group.id.clone()) => groups.push(group),
            _ => log::warn!("Ignoring an invalid or duplicate download group"),
        }
    }
    Ok(groups)
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadGroup {
    pub id: String,
    pub name: String,
    pub destination: String,
}

impl DownloadGroup {
    fn is_valid(&self) -> bool {
        !self.id.trim().is_empty()
            && !self.name.trim().is_empty()
            && !self.destination.trim().is_empty()
    }
}

pub fn replace_download_state(
    connection: &mut Connection,
    downloads_data: &str,
    queues_data: &str,
    groups: Option<Vec<DownloadGroup>>,
    portable: bool,
) -> Result<(), String> {
    let downloads = prepare_download_strings(downloads_data, portable)?;
    let queues = prepare_queue_strings(queues_data)?;
    let group_data = groups
        .map(|groups| {
            let mut ids = HashSet::new();
            if groups.iter().any(|group| !group.is_valid() || !ids.insert(&group.id)) {
                return Err("invalid download groups".to_string());
            }
            serde_json::to_string(&groups)
                .map_err(|error| format!("failed to encode download groups: {error}"))
        })
        .transpose()?;
    let transaction = connection
        .transaction()
        .map_err(|error| format!("failed to begin download state save: {error}"))?;
    replace_downloads_tx(&transaction, &downloads)?;
    replace_queues_tx(&transaction, &queues)?;
    if let Some(data) = group_data {
        transaction
            .execute(
                "INSERT INTO metadata (key, value) VALUES ('download_groups', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value
                 WHERE metadata.value <> excluded.value",
                [data],
            )
            .map_err(|error| format!("failed to save download groups: {error}"))?;
    }
    transaction
        .commit()
        .map_err(|error| format!("failed to commit download state save: {error}"))
}

/// Mutate exactly one persisted download inside a database transaction.
///
/// Native lifecycle code must not rebuild the renderer-owned download array:
/// doing so can overwrite a newer renderer snapshot, and encoding the loaded
/// JSON strings as an array produces double-encoded records. Validate the
/// complete persisted set before changing the target, then update only that
/// row while keeping the indexed columns in sync with its JSON document.
pub fn mutate_download<R, F>(
    connection: &mut Connection,
    id: &str,
    portable: bool,
    mutate: F,
) -> Result<R, String>
where
    F: FnOnce(&mut serde_json::Map<String, Value>) -> Result<R, String>,
{
    let transaction = connection
        .transaction()
        .map_err(|error| format!("failed to begin download mutation: {error}"))?;
    let records = {
        let mut statement = transaction
            .prepare("SELECT id, data FROM downloads ORDER BY rowid")
            .map_err(|error| format!("failed to prepare download mutation: {error}"))?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| format!("failed to read downloads for mutation: {error}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| format!("failed to read download for mutation: {error}"))?
    };

    let mut target = None;
    for (stored_id, data) in records {
        let value: Value = serde_json::from_str(&data)
            .map_err(|error| format!("persisted download '{stored_id}' is malformed: {error}"))?;
        let document_id = required_string(&value, "id")?;
        required_string(&value, "status")?;
        if document_id != stored_id {
            return Err(format!(
                "persisted download '{stored_id}' has mismatched document id"
            ));
        }
        if stored_id == id {
            target = Some(value);
        }
    }

    let mut value = target.ok_or_else(|| "download is no longer persisted".to_string())?;
    let original_value = value.clone();
    let object = value
        .as_object_mut()
        .ok_or_else(|| "persisted download is not an object".to_string())?;
    let result = mutate(object)?;
    if object.get("id").and_then(Value::as_str) != Some(id) {
        return Err("persisted download mutation cannot change its id".to_string());
    }
    remove_live_download_metadata(&mut value);
    if portable {
        remove_persisted_transfer_secrets(&mut value);
    }
    if value == original_value {
        return Ok(result);
    }
    let document_id = required_string(&value, "id")?;
    let status = required_string(&value, "status")?;
    let queue_id = value.get("queueId").and_then(Value::as_str);
    let data = serde_json::to_string(&value)
        .map_err(|error| format!("failed to encode persisted download: {error}"))?;
    let changed = transaction
        .execute(
            "UPDATE downloads
             SET status = ?1, queue_id = ?2, data = ?3
             WHERE id = ?4",
            params![status, queue_id, data, document_id],
        )
        .map_err(|error| format!("failed to mutate download '{id}': {error}"))?;
    if changed != 1 {
        return Err("download is no longer persisted".to_string());
    }
    transaction
        .commit()
        .map_err(|error| format!("failed to commit download mutation: {error}"))?;
    Ok(result)
}

/// Clear a media checkpoint before native cleanup removes its resumable asset.
/// This small transactional mutation closes the crash window before the
/// renderer can receive and persist its progress-invalidation event.
pub fn invalidate_media_progress_checkpoint(
    connection: &mut Connection,
    id: &str,
    portable: bool,
) -> Result<Option<String>, String> {
    mutate_download(connection, id, portable, |object| {
        let is_media_or_usenet = object.get("isMedia").and_then(Value::as_bool) == Some(true)
            || object
                .get("url")
                .and_then(Value::as_str)
                .is_some_and(crate::usenet::is_nzb_reference);
        if !is_media_or_usenet
            || object.get("status").and_then(Value::as_str) == Some("completed")
        {
            return Ok(None);
        }
        let previous_epoch = parse_progress_checkpoint_epoch(object.get("progressCheckpointEpoch"))
            .unwrap_or(0);
        let epoch = previous_epoch
            .checked_add(1)
            .ok_or_else(|| "media progress checkpoint epoch is exhausted".to_string())?
            .to_string();
        let had_estimated_total = object.get("totalIsEstimate").and_then(Value::as_bool) == Some(true);
        object.insert("progressCheckpointEpoch".to_string(), Value::String(epoch.clone()));
        for field in ["fraction", "downloadedBytes", "totalBytes", "totalIsEstimate"] {
            object.remove(field);
        }
        if had_estimated_total {
            object.remove("size");
        }
        Ok(Some(epoch))
    })
}

/// Return the durable checkpoint epoch used by native media progress events.
/// Reading it at worker admission lets the renderer recover if it missed the
/// one-shot invalidation event before a later media lifecycle starts.
pub fn media_progress_checkpoint_epoch(
    connection: &Connection,
    id: &str,
) -> Result<Option<String>, String> {
    let data: Option<String> = connection
        .query_row("SELECT data FROM downloads WHERE id = ?1", [id], |row| row.get(0))
        .optional()
        .map_err(|error| format!("failed to read media checkpoint epoch: {error}"))?;
    let Some(data) = data else {
        return Ok(None);
    };
    let value: Value = serde_json::from_str(&data)
        .map_err(|error| format!("persisted download '{id}' is malformed: {error}"))?;
    if value.get("isMedia").and_then(Value::as_bool) != Some(true)
        && !value.get("url").and_then(Value::as_str).is_some_and(crate::usenet::is_nzb_reference)
    {
        return Ok(None);
    }
    Ok(Some(
        parse_progress_checkpoint_epoch(value.get("progressCheckpointEpoch"))
            .unwrap_or(1)
            .to_string(),
    ))
}

fn remove_live_download_metadata(value: &mut Value) {
    if let Some(object) = value.as_object_mut() {
        // Error classifications and resolver phase are process-local
        // presentation metadata; never retain them in the persisted contract.
        object.remove("lastErrorKind");
        object.remove("lastResolverFallback");
    }
}

fn remove_persisted_transfer_secrets(value: &mut Value) {
    remove_live_download_metadata(value);
    let Some(object) = value.as_object_mut() else {
        return;
    };

    // These values are accepted from users, browser extensions, or URLs and
    // may contain credentials or bearer tokens. Portable queues keep their
    // useful metadata, but never persist these values beside the executable.
    // Safe, stable browser context is sanitized in place so a normal captured
    // download does not become unresumable merely because it has a Referer or
    // User-Agent. Unknown and credential-bearing headers still fail closed.
    let is_torrent = object.get("isTorrent").and_then(Value::as_bool) == Some(true);
    let mut removed_transfer_context = sanitize_portable_request_headers(object);
    for key in ["password", "cookies", "mirrors", "proxy"] {
        if object
            .get(key)
            .is_some_and(|value| !value.is_null() && !value_is_empty(value))
            && !(is_torrent && matches!(key, "password" | "cookies"))
        {
            removed_transfer_context = true;
        }
        object.remove(key);
    }

    if let Some(last_error) = object.get("lastError").and_then(Value::as_str) {
        object.insert(
            "lastError".to_string(),
            Value::String(crate::redact_sensitive_text(last_error)),
        );
    }

    sanitize_portable_torrent_trackers(object);
    sanitize_portable_torrent_exclude_trackers(object);
    sanitize_portable_torrent_web_seeds(object);

    if let Some(url) = object.get("url").and_then(Value::as_str) {
        if let Ok(mut parsed) = url::Url::parse(url) {
            let had_userinfo = !parsed.username().is_empty() || parsed.password().is_some();
            if parsed.scheme() == "magnet" {
                let mut serializer = url::form_urlencoded::Serializer::new(String::new());
                let mut retained_info_hash = false;
                let mut removed_query_context = false;
                for (key, value) in parsed.query_pairs() {
                    if key == "xt" || key == "dn" {
                        retained_info_hash |= key == "xt";
                        serializer.append_pair(&key, &value);
                    } else {
                        removed_query_context = true;
                    }
                }
                let removed_fragment = parsed.fragment().is_some();
                let safe_query = serializer.finish();
                let _ = parsed.set_username("");
                let _ = parsed.set_password(None);
                parsed.set_query((!safe_query.is_empty()).then_some(safe_query.as_str()));
                parsed.set_fragment(None);
                object.insert("url".to_string(), Value::String(parsed.to_string()));
                if had_userinfo || removed_query_context || removed_fragment || !retained_info_hash {
                    mark_portable_download_unresumable(object);
                }
            } else {
                let mut removed_secret_query = false;
                let mut serializer = url::form_urlencoded::Serializer::new(String::new());
                for (key, value) in parsed.query_pairs() {
                    let lower_key = key.to_ascii_lowercase();
                    let is_safe_public_param = matches!(
                        lower_key.as_str(),
                        "v" | "list"
                            | "index"
                            | "t"
                            | "id"
                            | "file"
                            | "download"
                            | "page"
                            | "format"
                            | "lang"
                            | "hl"
                            | "si"
                            | "pp"
                    );
                    if is_safe_public_param {
                        serializer.append_pair(&key, &value);
                    } else {
                        removed_secret_query = true;
                    }
                }
                let had_fragment = parsed.fragment().is_some();
                if had_userinfo || removed_secret_query || had_fragment {
                    let safe_query = serializer.finish();
                    let _ = parsed.set_username("");
                    let _ = parsed.set_password(None);
                    parsed.set_query((!safe_query.is_empty()).then_some(safe_query.as_str()));
                    parsed.set_fragment(None);
                    object.insert("url".to_string(), Value::String(parsed.to_string()));

                    // A queued transfer whose URL depended on userinfo or
                    // stripped query/fragment parameters must not silently
                    // auto-resume with a stripped URL.
                    mark_portable_download_unresumable(object);
                }
            }
        } else {
            object.insert("url".to_string(), Value::String(String::new()));
            mark_portable_download_unresumable(object);
        }
    }

    // Do not silently resume a queued transfer after removing request
    // credentials or other transfer-specific context. The URL may still be
    // valid, but its semantics have changed and the user must re-add it with
    // the required request settings.
    if removed_transfer_context {
        mark_portable_download_unresumable(object);
    }
}

const PORTABLE_NON_CREDENTIAL_REQUEST_HEADERS: &[&str] = &[
    "accept",
    "accept-charset",
    "accept-encoding",
    "accept-language",
    "cache-control",
    "connection",
    "dnt",
    "host",
    "if-match",
    "if-modified-since",
    "if-none-match",
    "if-range",
    "if-unmodified-since",
    "origin",
    "pragma",
    "priority",
    "range",
    "referer",
    "sec-ch-ua",
    "sec-ch-ua-mobile",
    "sec-ch-ua-platform",
    "sec-fetch-dest",
    "sec-fetch-mode",
    "sec-fetch-site",
    "sec-fetch-user",
    "sec-gpc",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "user-agent",
    "via",
    "warning",
];

const PORTABLE_PERSISTABLE_REQUEST_HEADERS: &[&str] = &[
    "accept",
    "accept-charset",
    "accept-encoding",
    "accept-language",
    "cache-control",
    "dnt",
    "origin",
    "pragma",
    "priority",
    "referer",
    "sec-ch-ua",
    "sec-ch-ua-mobile",
    "sec-ch-ua-platform",
    "sec-fetch-dest",
    "sec-fetch-mode",
    "sec-fetch-site",
    "sec-fetch-user",
    "sec-gpc",
    "user-agent",
];

fn portable_header_is_known_non_credential(name: &str) -> bool {
    PORTABLE_NON_CREDENTIAL_REQUEST_HEADERS
        .iter()
        .any(|candidate| *candidate == name)
}

fn portable_header_is_persistable(name: &str) -> bool {
    PORTABLE_PERSISTABLE_REQUEST_HEADERS
        .iter()
        .any(|candidate| *candidate == name)
}

fn sanitize_portable_request_header_value(name: &str, value: &str) -> Option<String> {
    if value.chars().any(char::is_control) {
        return None;
    }

    match name {
        "referer" => {
            let mut parsed = url::Url::parse(value).ok()?;
            if !matches!(parsed.scheme(), "http" | "https") {
                return None;
            }
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            parsed.set_query(None);
            parsed.set_fragment(None);
            Some(parsed.to_string())
        }
        "origin" => {
            let parsed = url::Url::parse(value).ok()?;
            matches!(parsed.scheme(), "http" | "https")
                .then(|| parsed.origin().ascii_serialization())
        }
        _ => Some(value.to_string()),
    }
}

fn portable_request_header_requires_recovery(name: &str, value: &str) -> bool {
    if value.trim().is_empty() {
        return false;
    }
    if value.chars().any(char::is_control) {
        return true;
    }

    if name == "referer" || name == "origin" {
        let Ok(parsed) = url::Url::parse(value) else {
            return true;
        };
        if !matches!(parsed.scheme(), "http" | "https") {
            return true;
        }
        if !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return true;
        }
        return name == "origin" && !parsed.path().is_empty() && parsed.path() != "/";
    }

    false
}

/// Remove unsafe request headers from portable persistence while retaining
/// sanitized, stable browser context. The boolean reports whether the input
/// contained credential-bearing, unknown, or malformed header context that
/// makes automatic restart unsafe. Torrent browser context is metadata-only:
/// it is removed without making a cached-metadata Torrent unresumable.
fn sanitize_portable_request_headers(object: &mut serde_json::Map<String, Value>) -> bool {
    let Some(raw_value) = object.get("headers").cloned() else {
        return false;
    };
    if raw_value.is_null() || value_is_empty(&raw_value) {
        object.remove("headers");
        return false;
    }

    let Some(raw_headers) = raw_value.as_str() else {
        object.remove("headers");
        return true;
    };

    if object.get("isTorrent").and_then(Value::as_bool) == Some(true) {
        object.remove("headers");
        return false;
    }

    let mut retained = Vec::new();
    let mut removed_context = false;
    for line in raw_headers.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((raw_name, raw_value)) = trimmed.split_once(':') else {
            removed_context = true;
            continue;
        };
        let name = raw_name.trim().to_ascii_lowercase();
        if !portable_header_is_known_non_credential(&name) {
            removed_context = true;
            continue;
        }
        if portable_request_header_requires_recovery(&name, raw_value.trim()) {
            removed_context = true;
        }
        let Some(sanitized_value) = sanitize_portable_request_header_value(&name, raw_value.trim())
        else {
            continue;
        };
        if portable_header_is_persistable(&name) {
            retained.push(format!("{}: {sanitized_value}", raw_name.trim()));
        }
    }

    if retained.is_empty() {
        object.remove("headers");
    } else {
        object.insert("headers".to_string(), Value::String(retained.join("\n")));
    }
    removed_context
}

fn sanitize_portable_torrent_tracker_field(
    object: &mut serde_json::Map<String, Value>,
    key: &str,
    normalize: fn(Option<&str>) -> Result<Option<String>, String>,
) {
    let Some(raw_value) = object.get(key).cloned() else {
        return;
    };
    let Some(raw) = raw_value.as_str().map(str::to_string) else {
        object.remove(key);
        mark_portable_download_unresumable(object);
        return;
    };
    let raw = raw.trim();
    if raw.is_empty() {
        object.remove(key);
        return;
    }
    let Some(normalized) = normalize(Some(raw)).ok().flatten() else {
        object.remove(key);
        mark_portable_download_unresumable(object);
        return;
    };

    let mut sanitized = Vec::new();
    let mut removed_context = false;
    for token in normalized.split(',') {
        if token == "*" {
            sanitized.push(token.to_string());
            continue;
        }
        let Ok(mut parsed) = url::Url::parse(token) else {
            object.remove(key);
            mark_portable_download_unresumable(object);
            return;
        };
        let had_context = !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some();
        if had_context {
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            parsed.set_query(None);
            parsed.set_fragment(None);
            removed_context = true;
        }
        sanitized.push(parsed.to_string());
    }

    if sanitized.is_empty() {
        object.remove(key);
    } else {
        object.insert(key.to_string(), Value::String(sanitized.join(",")));
    }
    if removed_context {
        mark_portable_download_unresumable(object);
    }
}

fn sanitize_portable_torrent_trackers(object: &mut serde_json::Map<String, Value>) {
    sanitize_portable_torrent_tracker_field(
        object,
        "torrentTrackers",
        crate::queue::normalize_torrent_trackers,
    );
}

fn sanitize_portable_torrent_exclude_trackers(object: &mut serde_json::Map<String, Value>) {
    sanitize_portable_torrent_tracker_field(
        object,
        "torrentExcludeTrackers",
        crate::queue::normalize_torrent_exclude_trackers,
    );
}

fn sanitize_portable_torrent_web_seeds(object: &mut serde_json::Map<String, Value>) {
    let mut removed_context = false;
    for field in ["torrentWebSeeds", "torrentWebSeedsNative"] {
        let Some(value) = object.get(field).cloned() else {
            continue;
        };
        let Some(entries) = value.as_array() else {
            object.remove(field);
            removed_context = true;
            continue;
        };
        let mut sanitized = Vec::with_capacity(entries.len());
        for entry in entries {
            let Some(mut entry_obj) = entry.as_object().cloned() else {
                removed_context = true;
                continue;
            };
            let Some(uri) = entry_obj.get("uri").and_then(Value::as_str) else {
                removed_context = true;
                continue;
            };
            let Ok(mut parsed) = url::Url::parse(uri.trim()) else {
                removed_context = true;
                continue;
            };
            let had_userinfo = !parsed.username().is_empty() || parsed.password().is_some();
            let had_query = parsed.query().is_some();
            let had_fragment = parsed.fragment().is_some();
            if had_userinfo || had_query || had_fragment {
                let _ = parsed.set_username("");
                let _ = parsed.set_password(None);
                parsed.set_query(None);
                parsed.set_fragment(None);
                entry_obj.insert("uri".to_string(), Value::String(parsed.to_string()));
                removed_context = true;
            }
            sanitized.push(Value::Object(entry_obj));
        }
        object.insert(field.to_string(), Value::Array(sanitized));
    }
    if removed_context {
        mark_portable_download_unresumable(object);
    }
}

fn value_is_empty(value: &Value) -> bool {
    value.as_str().is_some_and(str::is_empty)
        || value.as_array().is_some_and(Vec::is_empty)
        || value.as_object().is_some_and(serde_json::Map::is_empty)
}

fn mark_portable_download_unresumable(object: &mut serde_json::Map<String, Value>) {
    if object
        .get("status")
        .and_then(Value::as_str)
        .is_some_and(|status| status != "completed")
    {
        object.insert("status".to_string(), Value::String("failed".to_string()));
        object.insert("resumable".to_string(), Value::Bool(false));
        object.insert(
            "lastError".to_string(),
            Value::String(
                "Portable mode removed credentials or transfer settings from this persisted download; add it again to resume."
                    .to_string(),
            ),
        );
    }
}

fn sanitize_download_strings(downloads: &mut [String]) -> Result<(), String> {
    for data in downloads {
        let mut value: Value = serde_json::from_str(data).map_err(|error| {
            format!("failed to decode download for portable sanitization: {error}")
        })?;
        remove_persisted_transfer_secrets(&mut value);
        *data = serde_json::to_string(&value).map_err(|error| {
            format!("failed to encode download for portable sanitization: {error}")
        })?;
    }
    Ok(())
}

fn sanitize_persisted_downloads(connection: &mut Connection) -> Result<(), String> {
    let transaction = connection
        .transaction()
        .map_err(|error| format!("failed to begin portable download sanitization: {error}"))?;
    let records = {
        let mut statement = transaction
            .prepare("SELECT id, data FROM downloads")
            .map_err(|error| {
                format!("failed to prepare portable download sanitization: {error}")
            })?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| {
                format!("failed to read downloads for portable sanitization: {error}")
            })?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|error| {
            format!("failed to read download for portable sanitization: {error}")
        })?
    };

    for (id, data) in records {
        let mut value: Value = serde_json::from_str(&data).map_err(|error| {
            format!("failed to decode download '{id}' for portable sanitization: {error}")
        })?;
        remove_persisted_transfer_secrets(&mut value);
        let sanitized = serde_json::to_string(&value).map_err(|error| {
            format!("failed to encode download '{id}' for portable sanitization: {error}")
        })?;
        if sanitized != data {
            let sanitized_status = value.get("status").and_then(Value::as_str);
            transaction
                .execute(
                    "UPDATE downloads SET data = ?1, status = COALESCE(?2, status) WHERE id = ?3",
                    params![sanitized, sanitized_status, id],
                )
                .map_err(|error| format!("failed to sanitize download '{id}': {error}"))?;
        }
    }

    transaction
        .commit()
        .map_err(|error| format!("failed to commit portable download sanitization: {error}"))
}

fn replace_downloads_tx(transaction: &Transaction<'_>, downloads: &[String]) -> Result<(), String> {
    let removal_job_ids = {
        let mut statement = transaction
            .prepare_cached("SELECT id FROM download_removal_jobs")
            .map_err(|error| format!("failed to query removal jobs: {error}"))?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| format!("failed to read removal jobs: {error}"))?;
        let mut ids = HashSet::new();
        for row in rows {
            ids.insert(row.map_err(|error| error.to_string())?);
        }
        ids
    };

    struct ExistingRow {
        id: String,
        status: String,
        queue_id: Option<String>,
        data: String,
    }

    let existing_rows = {
        let mut statement = transaction
            .prepare_cached("SELECT id, status, queue_id, data FROM downloads ORDER BY rowid")
            .map_err(|error| format!("failed to read media checkpoint fences: {error}"))?;
        let rows = statement
            .query_map([], |row| {
                Ok(ExistingRow {
                    id: row.get(0)?,
                    status: row.get(1)?,
                    queue_id: row.get(2)?,
                    data: row.get(3)?,
                })
            })
            .map_err(|error| format!("failed to query media checkpoint fences: {error}"))?;
        let mut collected = Vec::new();
        for row in rows {
            collected
                .push(row.map_err(|error| format!("failed to read media checkpoint fence: {error}"))?);
        }
        collected
    };

    let mut existing_media_epochs = HashMap::new();
    for row in &existing_rows {
        if !row.data.contains("\"isMedia\"") && !row.data.contains("nzb://") {
            continue;
        }
        // A malformed pre-existing record must not block the renderer's
        // next full snapshot from repairing the downloads table.
        let Ok(value) = serde_json::from_str::<Value>(&row.data) else {
            continue;
        };
        let is_media_or_usenet = value.get("isMedia").and_then(Value::as_bool) == Some(true)
            || value
                .get("url")
                .and_then(Value::as_str)
                .is_some_and(crate::usenet::is_nzb_reference);
        if is_media_or_usenet {
            existing_media_epochs.insert(
                row.id.clone(),
                parse_progress_checkpoint_epoch(value.get("progressCheckpointEpoch")).unwrap_or(1),
            );
        }
    }

    struct PreparedDownload<'a> {
        id: String,
        status: String,
        queue_id: Option<String>,
        encoded: Cow<'a, str>,
    }

    let mut prepared = Vec::with_capacity(downloads.len());
    for data in downloads {
        let mut value: Value = serde_json::from_str(data)
            .map_err(|error| format!("failed to decode download: {error}"))?;
        let id = required_string(&value, "id")?.to_string();
        // Native removal intent and terminal tombstones outrank renderer snapshots.
        if removal_job_ids.contains(&id) {
            continue;
        }
        let status = required_string(&value, "status")?.to_string();
        let queue_id = value.get("queueId").and_then(Value::as_str).map(str::to_owned);
        let mut mutated = false;
        let is_media_or_usenet = value.get("isMedia").and_then(Value::as_bool) == Some(true)
            || value
                .get("url")
                .and_then(Value::as_str)
                .is_some_and(crate::usenet::is_nzb_reference);
        if is_media_or_usenet {
            let persisted_epoch = existing_media_epochs.get(&id).copied().unwrap_or(0);
            if parse_progress_checkpoint_epoch(value.get("progressCheckpointEpoch"))
                != Some(persisted_epoch)
            {
                fence_stale_media_progress(&mut value, persisted_epoch)?;
                mutated = true;
            }
        }
        let encoded: Cow<'_, str> = if mutated {
            Cow::Owned(
                serde_json::to_string(&value)
                    .map_err(|error| format!("failed to encode download '{id}': {error}"))?,
            )
        } else {
            Cow::Borrowed(data.as_str())
        };
        prepared.push(PreparedDownload {
            id,
            status,
            queue_id,
            encoded,
        });
    }

    // Differential fast path: when existing non-removal rows appear in the exact
    // same leading order as `prepared` (the common case for progress/status
    // updates and appends), skip unchanged rows and only UPDATE/INSERT deltas.
    let existing_non_removal: Vec<&ExistingRow> = existing_rows
        .iter()
        .filter(|row| !removal_job_ids.contains(&row.id))
        .collect();
    let can_diff_in_place = prepared.len() >= existing_non_removal.len()
        && existing_non_removal
            .iter()
            .zip(prepared.iter())
            .all(|(existing, next)| existing.id == next.id);

    if can_diff_in_place {
        let mut update_stmt = transaction
            .prepare_cached(
                "UPDATE downloads SET status = ?1, queue_id = ?2, data = ?3 WHERE id = ?4",
            )
            .map_err(|error| format!("failed to prepare download update: {error}"))?;
        let mut insert_stmt = transaction
            .prepare_cached(
                "INSERT INTO downloads (id, status, queue_id, data) VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(|error| format!("failed to prepare download insert: {error}"))?;
        for (idx, next) in prepared.iter().enumerate() {
            if let Some(existing) = existing_non_removal.get(idx) {
                if existing.status != next.status
                    || existing.queue_id != next.queue_id
                    || existing.data != next.encoded.as_ref()
                {
                    update_stmt
                        .execute(params![
                            next.status,
                            next.queue_id,
                            next.encoded.as_ref(),
                            next.id
                        ])
                        .map_err(|error| format!("failed to update download '{}': {error}", next.id))?;
                }
            } else {
                insert_stmt
                    .execute(params![
                        next.id,
                        next.status,
                        next.queue_id,
                        next.encoded.as_ref()
                    ])
                    .map_err(|error| format!("failed to save download '{}': {error}", next.id))?;
            }
        }
        return Ok(());
    }

    transaction
        .execute("DELETE FROM downloads WHERE id NOT IN (SELECT id FROM download_removal_jobs)", [])
        .map_err(|error| format!("failed to clear downloads: {error}"))?;
    let mut insert_stmt = transaction
        .prepare_cached("INSERT INTO downloads (id, status, queue_id, data) VALUES (?1, ?2, ?3, ?4)")
        .map_err(|error| format!("failed to prepare download insert: {error}"))?;
    for next in prepared {
        insert_stmt
            .execute(params![next.id, next.status, next.queue_id, next.encoded.as_ref()])
            .map_err(|error| format!("failed to save download '{}': {error}", next.id))?;
    }
    Ok(())
}

fn parse_progress_checkpoint_epoch(value: Option<&Value>) -> Option<u64> {
    match value {
        None => Some(0),
        Some(Value::String(epoch)) => epoch
            .parse::<u64>()
            .ok(),
        Some(_) => None,
    }
}

fn fence_stale_media_progress(value: &mut Value, persisted_epoch: u64) -> Result<(), String> {
    let object = value
        .as_object_mut()
        .ok_or_else(|| "persisted media download is not an object".to_string())?;
    let had_estimated_total = object.get("totalIsEstimate").and_then(Value::as_bool) == Some(true);
    object.insert(
        "progressCheckpointEpoch".to_string(),
        Value::String(persisted_epoch.to_string()),
    );
    for field in ["fraction", "downloadedBytes", "totalBytes", "totalIsEstimate"] {
        object.remove(field);
    }
    if had_estimated_total {
        object.remove("size");
    }
    Ok(())
}

pub fn load_queues(connection: &Connection) -> Result<Vec<String>, String> {
    query_string_column(connection, "SELECT data FROM queues ORDER BY rowid")
}

pub fn replace_queues(connection: &mut Connection, data: &str) -> Result<(), String> {
    let strings = prepare_queue_strings(data)?;
    let transaction = connection
        .transaction()
        .map_err(|error| format!("failed to begin queue save: {error}"))?;
    replace_queues_tx(&transaction, &strings)?;
    transaction
        .commit()
        .map_err(|error| format!("failed to commit queue save: {error}"))
}

fn prepare_download_strings(data: &str, portable: bool) -> Result<Vec<String>, String> {
    let values: Vec<Value> = serde_json::from_str(data)
        .map_err(|error| format!("failed to decode downloads: {error}"))?;
    values
        .into_iter()
        .map(|mut value| {
            remove_live_download_metadata(&mut value);
            if portable {
                remove_persisted_transfer_secrets(&mut value);
            }
            serde_json::to_string(&value)
                .map_err(|error| format!("failed to encode download: {error}"))
        })
        .collect()
}

fn prepare_queue_strings(data: &str) -> Result<Vec<String>, String> {
    let values: Vec<Value> =
        serde_json::from_str(data).map_err(|error| format!("failed to decode queues: {error}"))?;
    values
        .iter()
        .map(|value| {
            serde_json::to_string(value).map_err(|error| format!("failed to encode queue: {error}"))
        })
        .collect()
}

fn replace_queues_tx(transaction: &Transaction<'_>, queues: &[String]) -> Result<(), String> {
    transaction
        .execute("DELETE FROM queues", [])
        .map_err(|error| format!("failed to clear queues: {error}"))?;
    for data in queues {
        let value: Value = serde_json::from_str(data)
            .map_err(|error| format!("failed to decode queue: {error}"))?;
        let id = required_string(&value, "id")?;
        transaction
            .execute(
                "INSERT INTO queues (id, data) VALUES (?1, ?2)",
                params![id, data],
            )
            .map_err(|error| format!("failed to save queue '{id}': {error}"))?;
    }
    Ok(())
}

fn required_string<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("persisted item is missing '{key}'"))
}

pub fn load_ownership(connection: &Connection) -> Result<Vec<(String, String, Vec<String>)>, String> {
    let mut statement = connection
        .prepare(
            "SELECT ownership.id, ownership.primary_path, paths.paths
             FROM download_ownership AS ownership
             LEFT JOIN download_owned_paths AS paths ON paths.id = ownership.id",
        )
        .map_err(|error| format!("failed to prepare ownership query: {error}"))?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(|error| format!("failed to query ownership data: {error}"))?;
    let mut ownership = Vec::new();
    for row in rows {
        let (id, primary_path, encoded_paths) =
            row.map_err(|error| format!("failed to read ownership data: {error}"))?;
        let owned_paths = match encoded_paths {
            Some(encoded) => {
                let paths = serde_json::from_str::<Vec<String>>(&encoded).map_err(|error| {
                    format!("failed to decode owned paths for download '{id}': {error}")
                })?;
                if paths.is_empty() {
                    vec![primary_path.clone()]
                } else {
                    paths
                }
            }
            None => vec![primary_path.clone()],
        };
        ownership.push((id, primary_path, owned_paths));
    }
    Ok(ownership)
}

pub fn set_ownership_paths(
    connection: &mut Connection,
    id: &str,
    primary_path: &str,
    paths: &[String],
) -> Result<(), String> {
    // The path collision check and both ownership writes must be one SQLite
    // transaction. Otherwise two concurrent admissions can both observe an
    // empty registry and claim the same output before either insert becomes
    // visible to the other.
    let transaction = connection
        .transaction()
        .map_err(|error| format!("failed to begin download ownership transaction: {error}"))?;
    set_ownership_paths_checked(&transaction, id, primary_path, paths, &[])?;
    transaction
        .commit()
        .map_err(|error| format!("failed to commit download ownership transaction: {error}"))
}

fn set_ownership_paths_checked(
    connection: &Connection,
    id: &str,
    primary_path: &str,
    paths: &[String],
    removal_paths: &[String],
) -> Result<(), String> {
    let mut statement = connection
        .prepare(
            "SELECT ownership.id, ownership.primary_path, paths.paths, removal.paths
             FROM download_ownership AS ownership
             LEFT JOIN download_owned_paths AS paths ON paths.id = ownership.id
             LEFT JOIN download_removal_paths AS removal ON removal.id = ownership.id
             WHERE ownership.id <> ?1",
        )
        .map_err(|error| format!("failed to prepare download ownership check: {error}"))?;
    let existing = statement
        .query_map(params![id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .map_err(|error| format!("failed to check download ownership paths: {error}"))?;
    for row in existing {
        let (existing_id, existing_primary, encoded_owned, encoded_removal) =
            row.map_err(|error| format!("failed to read download ownership paths: {error}"))?;
        let owned = match encoded_owned {
            Some(encoded) => {
                let paths = serde_json::from_str::<Vec<String>>(&encoded).map_err(|error| {
                    format!("failed to decode owned paths for download '{existing_id}': {error}")
                })?;
                if paths.is_empty() {
                    vec![existing_primary.clone()]
                } else {
                    paths
                }
            }
            None => vec![existing_primary.clone()],
        };
        let removal = match encoded_removal {
            Some(encoded) => serde_json::from_str::<Vec<String>>(&encoded).map_err(|error| {
                format!(
                    "failed to decode removal paths for download '{existing_id}': {error}"
                )
            })?,
            None => Vec::new(),
        };
        let new_paths = std::iter::once(primary_path)
            .chain(paths.iter().map(String::as_str))
            .chain(removal_paths.iter().map(String::as_str));
        let existing_paths = std::iter::once(existing_primary.as_str())
            .chain(owned.iter().map(String::as_str))
            .chain(removal.iter().map(String::as_str));
        if new_paths.clone().any(|new_path| {
            existing_paths
                .clone()
                .any(|existing_path| crate::platform::paths_equal(Path::new(new_path), Path::new(existing_path)))
        }) {
            return Err("Download destination is already owned by another Firelink download".to_string());
        }
    }

    connection
        .execute(
            "INSERT INTO download_ownership (id, primary_path) VALUES (?1, ?2)
             ON CONFLICT(id) DO UPDATE SET primary_path = excluded.primary_path",
            params![id, primary_path],
        )
        .map_err(|error| format!("failed to save ownership data: {error}"))?;
    let encoded_paths = serde_json::to_string(paths)
        .map_err(|error| format!("failed to encode download ownership paths: {error}"))?;
    connection
        .execute(
            "INSERT INTO download_owned_paths (id, paths) VALUES (?1, ?2)
             ON CONFLICT(id) DO UPDATE SET paths = excluded.paths",
            params![id, encoded_paths],
        )
        .map_err(|error| format!("failed to save download ownership path list: {error}"))?;
    Ok(())
}

pub fn set_ownership_and_removal_paths(
    connection: &mut Connection,
    id: &str,
    primary_path: &str,
    paths: &[String],
    removal_paths: &[String],
) -> Result<(), String> {
    // Ownership and the planned deletion reservation are one safety
    // boundary.  Do not leave a partially-written reservation behind if the
    // second table write fails or the process crashes between writes.
    let transaction = connection
        .transaction()
        .map_err(|error| format!("failed to begin torrent ownership transaction: {error}"))?;
    set_ownership_paths_checked(&transaction, id, primary_path, paths, removal_paths)?;
    if removal_paths.is_empty() {
        transaction
            .execute(
                "DELETE FROM download_removal_paths WHERE id = ?1",
                params![id],
            )
            .map_err(|error| format!("failed to clear torrent removal paths: {error}"))?;
    } else {
        let encoded_paths = serde_json::to_string(removal_paths)
            .map_err(|error| format!("failed to encode torrent removal paths: {error}"))?;
        transaction
            .execute(
                "INSERT INTO download_removal_paths (id, paths) VALUES (?1, ?2)
                 ON CONFLICT(id) DO UPDATE SET paths = excluded.paths",
                params![id, encoded_paths],
            )
            .map_err(|error| format!("failed to save torrent removal paths: {error}"))?;
    }
    transaction
        .commit()
        .map_err(|error| format!("failed to commit torrent ownership transaction: {error}"))
}

/// Reclaim reservations left behind by a process crash after a terminal
/// Torrent outcome.  Active, queued, and paused records remain reserved: a
/// future lifecycle may still ask Aria2 to remove those paths.  A terminal
/// record is reclaimed only after every reserved path is absent, proving that
/// Aria2's unselected-file cleanup was observed.  Failed records are treated
/// conservatively as well because Aria2 may leave unselected files behind on
/// an error.
pub fn reconcile_torrent_removal_paths_after_restart(
    connection: &Connection,
) -> Result<usize, String> {
    let mut statement = connection
        .prepare(
            "SELECT removal.id, removal.paths, downloads.status
             FROM download_removal_paths AS removal
             LEFT JOIN downloads ON downloads.id = removal.id",
        )
        .map_err(|error| format!("failed to prepare torrent removal recovery query: {error}"))?;
    let rows = statement
        .query_map([], |row| {
            let id: String = row.get(0)?;
            let paths: String = row.get(1)?;
            let status: Option<String> = row.get(2)?;
            Ok((id, paths, status))
        })
        .map_err(|error| format!("failed to query torrent removal recovery data: {error}"))?;

    let mut reclaim = Vec::new();
    for row in rows {
        let (id, encoded_paths, status) =
            row.map_err(|error| format!("failed to read torrent removal recovery data: {error}"))?;
        let paths = match serde_json::from_str::<Vec<String>>(&encoded_paths) {
            Ok(paths)
                if !paths.is_empty()
                    && paths.iter().all(|path| {
                        let path = Path::new(path);
                        path.is_absolute()
                            && !path.components().any(|component| {
                                matches!(component, Component::CurDir | Component::ParentDir)
                            })
                    }) =>
            {
                paths
            }
            // Malformed or empty reservations are retained for conservative
            // manual recovery rather than being silently discarded.
            _ => continue,
        };
        let Some(status) = status else {
            continue;
        };
        let should_reclaim = match status.as_str() {
            "failed" | "completed" => paths
                .iter()
                .all(|path| torrent_removal_path_is_absent(Path::new(path))),
            _ => false,
        };
        if should_reclaim {
            reclaim.push(id);
        }
    }

    let mut reclaimed = 0;
    for id in reclaim {
        reclaimed += connection
            .execute(
                "DELETE FROM download_removal_paths WHERE id = ?1",
                params![id],
            )
            .map_err(|error| format!("failed to reclaim torrent removal paths: {error}"))?;
    }
    Ok(reclaimed)
}

fn torrent_removal_path_is_absent(path: &Path) -> bool {
    matches!(
        fs::symlink_metadata(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound
    )
}

pub fn remove_ownership(connection: &Connection, id: &str) -> Result<(), String> {
    connection
        .execute_batch("SAVEPOINT remove_ownership_tx;")
        .map_err(|error| format!("failed to begin ownership removal transaction: {error}"))?;
    let result = (|| {
        connection
            .execute("DELETE FROM download_removal_paths WHERE id = ?1", params![id])
            .map_err(|error| format!("failed to delete torrent removal paths: {error}"))?;
        connection
            .execute("DELETE FROM download_owned_paths WHERE id = ?1", params![id])
            .map_err(|error| format!("failed to delete download ownership paths: {error}"))?;
        connection
            .execute("DELETE FROM download_ownership WHERE id = ?1", params![id])
            .map_err(|error| format!("failed to delete ownership data: {error}"))?;
        Ok(())
    })();
    match result {
        Ok(()) => connection
            .execute_batch("RELEASE SAVEPOINT remove_ownership_tx;")
            .map_err(|error| format!("failed to commit ownership removal transaction: {error}")),
        Err(error) => {
            let _ = connection
                .execute_batch("ROLLBACK TO SAVEPOINT remove_ownership_tx; RELEASE SAVEPOINT remove_ownership_tx;");
            Err(error)
        }
    }
}

pub fn remove_torrent_removal_paths(connection: &Connection, id: &str) -> Result<(), String> {
    connection
        .execute("DELETE FROM download_removal_paths WHERE id = ?1", params![id])
        .map_err(|error| format!("failed to clear torrent removal paths: {error}"))?;
    Ok(())
}

pub fn load_torrent_removal_paths(
    connection: &Connection,
    id: &str,
) -> Result<Vec<String>, String> {
    connection
        .query_row(
            "SELECT paths FROM download_removal_paths WHERE id = ?1",
            params![id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| format!("failed to read torrent removal paths: {error}"))?
        .map(|value| {
            serde_json::from_str::<Vec<String>>(&value)
                .map_err(|error| format!("failed to decode torrent removal paths: {error}"))
        })
        .transpose()
        .map(|paths| paths.unwrap_or_default())
}

pub fn load_all_torrent_removal_paths(
    connection: &Connection,
) -> Result<Vec<(String, Vec<String>)>, String> {
    let mut statement = connection
        .prepare("SELECT id, paths FROM download_removal_paths")
        .map_err(|error| format!("failed to prepare torrent removal ownership query: {error}"))?;
    let rows = statement
        .query_map([], |row| {
            let id: String = row.get(0)?;
            let encoded: String = row.get(1)?;
            Ok((id, encoded))
        })
        .map_err(|error| format!("failed to query torrent removal ownership: {error}"))?;

    rows.map(|row| {
        let (id, encoded) = row
            .map_err(|error| format!("failed to read torrent removal ownership: {error}"))?;
        let paths = serde_json::from_str::<Vec<String>>(&encoded).map_err(|error| {
            format!("failed to decode torrent removal paths for download '{id}': {error}")
        })?;
        Ok((id, paths))
    })
    .collect()
}

pub fn has_user_data(connection: &Connection) -> Result<bool, String> {
    connection
        .query_row(
            "SELECT
                EXISTS(SELECT 1 FROM settings WHERE id = 1)
                OR EXISTS(SELECT 1 FROM downloads)
                OR EXISTS(SELECT 1 FROM queues)",
            [],
            |row| row.get(0),
        )
        .map_err(|error| format!("failed to inspect existing user data: {error}"))
}

pub fn record_notice(connection: &Connection, key: &str) -> Result<(), String> {
    connection
        .execute(
            "INSERT INTO migration_events (key, consumed) VALUES (?1, 0)
             ON CONFLICT(key) DO NOTHING",
            params![key],
        )
        .map_err(|error| format!("failed to record migration notice: {error}"))?;
    Ok(())
}

pub fn has_pending_notice(connection: &Connection, key: &str) -> Result<bool, String> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM migration_events WHERE key = ?1 AND consumed = 0)",
            params![key],
            |row| row.get::<_, bool>(0),
        )
        .map_err(|error| format!("failed to read migration notice: {error}"))
}

pub fn consume_notice(connection: &Connection, key: &str) -> Result<(), String> {
    connection
        .execute(
            "UPDATE migration_events SET consumed = 1 WHERE key = ?1",
            params![key],
        )
        .map_err(|error| format!("failed to consume migration notice: {error}"))?;
    Ok(())
}

pub fn acknowledge_pairing_token_notice(connection: &Connection) -> Result<(), String> {
    consume_notice(connection, TOKEN_CHANGED_NOTICE)
}

pub(crate) fn generate_pairing_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

/// Read the extension pairing token from portable settings JSON.
/// Standard-mode settings are sanitized so this field is never a credential
/// source outside the explicit portable-storage exception.
pub fn load_pairing_token_from_settings(connection: &Connection) -> Result<Option<String>, String> {
    let Some(settings_json) = load_settings(connection)? else {
        return Ok(None);
    };
    let value: serde_json::Value = serde_json::from_str(&settings_json)
        .map_err(|error| format!("failed to decode settings: {error}"))?;
    let state = value.get("state").unwrap_or(&value);
    let token = state
        .get("extensionPairingToken")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    Ok(token)
}

/// Write (or update) the extension pairing token inside portable settings JSON.
/// Keeps all other settings fields intact.
pub fn save_pairing_token_to_settings(
    connection: &Connection,
    token: &str,
    initialize_if_missing: bool,
) -> Result<(), String> {
    let Some(settings_json) = load_settings(connection)? else {
        if !initialize_if_missing {
            // Settings have not been persisted yet. Standard mode keeps the
            // first-run token session-only until the user grants credential-
            // store access; portable mode opts into initialization explicitly.
            return Ok(());
        }
        let initial = serde_json::json!({
            "state": { "extensionPairingToken": token },
            "version": 3
        });
        let serialized = serde_json::to_string(&initial)
            .map_err(|error| format!("failed to encode initial settings: {error}"))?;
        return save_settings(connection, &serialized);
    };
    let mut value: serde_json::Value = serde_json::from_str(&settings_json)
        .map_err(|error| format!("failed to decode settings: {error}"))?;
    let state = if value.get("state").is_some() {
        value
            .get_mut("state")
            .and_then(serde_json::Value::as_object_mut)
            .ok_or_else(|| "persisted settings state must be an object".to_string())?
    } else {
        value
            .as_object_mut()
            .ok_or_else(|| "persisted settings must be an object".to_string())?
    };
    state.insert(
        "extensionPairingToken".to_string(),
        serde_json::Value::String(token.to_string()),
    );
    let updated = serde_json::to_string(&value)
        .map_err(|error| format!("failed to encode settings: {error}"))?;
    save_settings(connection, &updated)
}

/// Remove a pairing token from a serialized settings document.
///
/// Standard-mode settings must never carry the extension HMAC secret. The
/// portable path deliberately preserves it separately through
/// `preserve_portable_pairing_token`.
pub fn strip_pairing_token_from_settings(data: &str) -> Result<String, String> {
    let (sanitized, _, _) = sanitize_settings_text(data, true)?;
    Ok(sanitized)
}

/// Keep a legacy token in the standard settings document while credential-store
/// migration is pending. The backend never returns this copy to the frontend;
/// it is retained only so an unavailable credential store cannot turn a later
/// settings save into permanent pairing loss.
pub fn preserve_legacy_pairing_token(
    existing: Option<&str>,
    incoming: &str,
) -> Result<String, String> {
    let Some(existing) = existing else {
        return Ok(incoming.to_string());
    };
    let (_, token, _) = sanitize_settings_text(existing, true)?;
    let Some(token) = token.filter(|value| !value.trim().is_empty()) else {
        return Ok(incoming.to_string());
    };

    let mut document: Value = serde_json::from_str(incoming)
        .map_err(|error| format!("failed to decode settings for legacy token preservation: {error}"))?;
    let state = if document.get("state").is_some() {
        document
            .get_mut("state")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| "persisted settings state must be an object".to_string())?
    } else {
        document
            .as_object_mut()
            .ok_or_else(|| "persisted settings must be an object".to_string())?
    };
    state.insert("extensionPairingToken".to_string(), Value::String(token));
    serde_json::to_string(&document)
        .map_err(|error| format!("failed to encode settings with pending pairing token: {error}"))
}

/// Read a legacy pairing token from the settings database without changing it.
pub fn read_pairing_token_from_settings(
    connection: &Connection,
) -> Result<Option<String>, String> {
    let Some(settings) = load_settings(connection)? else {
        return Ok(None);
    };
    let (_, token, _) = sanitize_settings_text(&settings, true)?;
    Ok(token.filter(|value| !value.trim().is_empty()))
}

/// Return whether persisted settings record explicit user consent for OS
/// credential-store access (`state.keychainAccessGranted == true`).
pub fn is_keychain_access_granted(connection: &Connection) -> Result<bool, String> {
    let Some(settings) = load_settings(connection)? else {
        return Ok(false);
    };
    let document: Value = serde_json::from_str(&settings)
        .map_err(|error| format!("failed to decode settings: {error}"))?;
    let state = document.get("state").unwrap_or(&document);
    Ok(state
        .get("keychainAccessGranted")
        .and_then(Value::as_bool)
        .unwrap_or(false))
}

/// Remove a legacy pairing token from the settings database.
pub fn remove_pairing_token_from_settings(connection: &Connection) -> Result<(), String> {
    let Some(settings) = load_settings(connection)? else {
        return Ok(());
    };
    let (sanitized, _, _) = sanitize_settings_text(&settings, true)?;
    if sanitized != settings {
        save_settings(connection, &sanitized)?;
    }
    Ok(())
}

/// Migrate any legacy standard-mode token into the OS credential store.
///
/// The settings copy is removed only after the credential-store write succeeds.
/// If cleanup fails after writing the credential, restore its previous state
/// so a later retry can complete the migration.
#[cfg(all(test, target_os = "macos"))]
pub fn migrate_legacy_pairing_token(connection: &Connection) -> Result<(), String> {
    let Some(legacy_token) = read_pairing_token_from_settings(connection)? else {
        return Ok(());
    };

    // Hold the same lock used by the public credential-store commands across
    // the complete read/write/cleanup sequence. Otherwise a concurrent grant,
    // regeneration, or delete could invalidate the rollback decision.
    let _keyring_guard = lock_keyring_operations()?;
    let previous_token = get_keychain_password_if_present_unlocked(PAIRING_TOKEN_KEYCHAIN_ID)?;
    let wrote_legacy_token = previous_token
        .as_deref()
        .is_none_or(|token| token.trim().is_empty());
    if wrote_legacy_token {
        set_keychain_password_unlocked(PAIRING_TOKEN_KEYCHAIN_ID, &legacy_token)?;
    }

    if let Err(error) = remove_pairing_token_from_settings(connection) {
        if wrote_legacy_token {
            let rollback = match previous_token {
                Some(token) => set_keychain_password_unlocked(PAIRING_TOKEN_KEYCHAIN_ID, &token),
                None => delete_keychain_password_unlocked(PAIRING_TOKEN_KEYCHAIN_ID),
            };
            if let Err(rollback_error) = rollback {
                return Err(format!(
                    "failed to remove the legacy pairing token after credential-store migration: {error}; credential-store rollback also failed: {rollback_error}"
                ));
            }
        }
        return Err(format!(
            "failed to remove the legacy pairing token after credential-store migration: {error}"
        ));
    }

    Ok(())
}

/// Migrate a legacy settings-stored pairing token into the OS credential store
/// without nesting `DbState` and `KEYRING_OPERATION_LOCK` (preventing AB-BA
/// deadlocks with commands that lock `DbState` before Keychain operations).
pub fn migrate_legacy_pairing_token_without_holding_db(database: &DbState) -> Result<(), String> {
    let legacy_token = {
        let connection = database.lock()?;
        read_pairing_token_from_settings(&connection)?
    };
    let Some(legacy_token) = legacy_token else {
        return Ok(());
    };

    let (previous_token, wrote_legacy_token) = {
        let _keyring_guard = lock_keyring_operations()?;
        let previous_token = get_keychain_password_if_present_unlocked(PAIRING_TOKEN_KEYCHAIN_ID)?;
        let wrote_legacy_token = previous_token
            .as_deref()
            .is_none_or(|token| token.trim().is_empty());
        if wrote_legacy_token {
            set_keychain_password_unlocked(PAIRING_TOKEN_KEYCHAIN_ID, &legacy_token)?;
        }
        (previous_token, wrote_legacy_token)
    };

    let remove_result = {
        let connection = database.lock()?;
        remove_pairing_token_from_settings(&connection)
    };
    if let Err(error) = remove_result {
        if wrote_legacy_token {
            let _keyring_guard = lock_keyring_operations()?;
            // Only roll back if no concurrent regeneration replaced the token
            // after we dropped `_keyring_guard`.
            let current_token =
                get_keychain_password_if_present_unlocked(PAIRING_TOKEN_KEYCHAIN_ID)?;
            if current_token.as_deref() == Some(legacy_token.as_str()) {
                let rollback = match previous_token {
                    Some(token) => {
                        set_keychain_password_unlocked(PAIRING_TOKEN_KEYCHAIN_ID, &token)
                    }
                    None => delete_keychain_password_unlocked(PAIRING_TOKEN_KEYCHAIN_ID),
                };
                if let Err(rollback_error) = rollback {
                    return Err(format!(
                        "failed to remove the legacy pairing token after credential-store migration: {error}; credential-store rollback also failed: {rollback_error}"
                    ));
                }
            }
        }
        return Err(format!(
            "failed to remove the legacy pairing token after credential-store migration: {error}"
        ));
    }

    Ok(())
}

pub fn get_or_create_keychain_pairing_token() -> Result<String, String> {
    let _guard = lock_keyring_operations()?;
    if let Some(token) = get_keychain_password_if_present_unlocked(PAIRING_TOKEN_KEYCHAIN_ID)?
        .filter(|token| !token.trim().is_empty())
    {
        return Ok(token);
    }
    let token = generate_pairing_token();
    set_keychain_password_unlocked(PAIRING_TOKEN_KEYCHAIN_ID, &token)?;
    Ok(token)
}

fn ensure_keyring_store() -> Result<(), String> {
    if keyring_core::get_default_store().is_some() {
        return Ok(());
    }

    static STORE_INIT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = STORE_INIT_LOCK
        .lock()
        .map_err(|_| "keyring store initialization lock is unavailable".to_string())?;

    if keyring_core::get_default_store().is_some() {
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        let store = apple_native_keyring_store::keychain::Store::new()
            .map_err(|error| error.to_string())?;
        keyring_core::set_default_store(store);
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        let store =
            windows_native_keyring_store::Store::new().map_err(|error| error.to_string())?;
        keyring_core::set_default_store(store);
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        let store =
            zbus_secret_service_keyring_store::Store::new().map_err(|error| error.to_string())?;
        keyring_core::set_default_store(store);
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Err("No native keyring store is available for this platform".to_string())
    }
}

fn keychain_entry_with_target(
    id: &str,
    target: Option<&str>,
) -> Result<keyring_core::Entry, String> {
    ensure_keyring_store()?;
    if let Some(target) = target {
        return keyring_core::Entry::new_with_modifiers(
            KEYCHAIN_SERVICE,
            id,
            &std::collections::HashMap::from([("target", target)]),
        )
        .map_err(|error| error.to_string());
    }
    keyring_core::Entry::new(KEYCHAIN_SERVICE, id).map_err(|error| error.to_string())
}

fn keychain_entry(id: &str) -> Result<keyring_core::Entry, String> {
    #[cfg(target_os = "linux")]
    {
        return keychain_entry_with_target(id, Some("default"));
    }

    #[cfg(not(target_os = "linux"))]
    keychain_entry_with_target(id, None)
}

fn lock_keyring_operations() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    KEYRING_OPERATION_LOCK
        .lock()
        .map_err(|_| "keyring operation lock is unavailable".to_string())
}

#[cfg(target_os = "linux")]
fn legacy_linux_keychain_entries(id: &str) -> Result<Vec<keyring_core::Entry>, String> {
    ensure_keyring_store()?;
    let entries = keyring_core::Entry::search(&std::collections::HashMap::from([
        ("service", KEYCHAIN_SERVICE),
        ("username", id),
    ]))
    .map_err(|error| error.to_string())?;
    let mut legacy = Vec::new();
    for entry in entries {
        let attributes = entry.get_attributes().map_err(|error| error.to_string())?;
        if !attributes.contains_key("target") {
            legacy.push(entry);
        }
    }
    Ok(legacy)
}

#[cfg(target_os = "linux")]
fn unique_legacy_linux_keychain_entry(id: &str) -> Result<Option<keyring_core::Entry>, String> {
    let mut entries = legacy_linux_keychain_entries(id)?;
    match entries.len() {
        0 => Ok(None),
        1 => Ok(entries.pop()),
        count => Err(format!(
            "Entry is matched by {count} legacy Linux credentials"
        )),
    }
}

fn set_keychain_password_unlocked(id: &str, password: &str) -> Result<(), String> {
    let entry = keychain_entry(id)?;

    #[cfg(target_os = "linux")]
    if let Err(error) = entry.get_credential() {
        match error {
            keyring_core::Error::NoEntry => {
                if let Some(legacy) = unique_legacy_linux_keychain_entry(id)? {
                    return legacy
                        .set_password(password)
                        .map_err(|error| error.to_string());
                }
            }
            error => return Err(error.to_string()),
        }
    }

    entry
        .set_password(password)
        .map_err(|error| error.to_string())
}

pub fn set_keychain_password(id: &str, password: &str) -> Result<(), String> {
    let _guard = lock_keyring_operations()?;
    set_keychain_password_unlocked(id, password)
}

fn get_keychain_password_if_present_unlocked(id: &str) -> Result<Option<String>, String> {
    let entry = keychain_entry(id)?;
    match entry.get_password() {
        Ok(password) => Ok(Some(password)),
        #[cfg(target_os = "linux")]
        Err(keyring_core::Error::NoEntry) => unique_legacy_linux_keychain_entry(id)?
            .map(|legacy| legacy.get_password().map_err(|error| error.to_string()))
            .transpose(),
        #[cfg(not(target_os = "linux"))]
        Err(keyring_core::Error::NoEntry) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn get_keychain_password_unlocked(id: &str) -> Result<String, String> {
    get_keychain_password_if_present_unlocked(id)?
        .ok_or_else(|| keyring_core::Error::NoEntry.to_string())
}

pub fn get_keychain_password(id: &str) -> Result<String, String> {
    let _guard = lock_keyring_operations()?;
    get_keychain_password_unlocked(id)
}

fn delete_keychain_password_unlocked(id: &str) -> Result<(), String> {
    let entry = keychain_entry(id)?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring_core::Error::NoEntry) => {}
        Err(error) => return Err(error.to_string()),
    }

    #[cfg(target_os = "linux")]
    for legacy in legacy_linux_keychain_entries(id)? {
        match legacy.delete_credential() {
            Ok(()) | Err(keyring_core::Error::NoEntry) => {}
            Err(error) => return Err(error.to_string()),
        }
    }

    Ok(())
}

pub fn delete_keychain_password(id: &str) -> Result<(), String> {
    let _guard = lock_keyring_operations()?;
    delete_keychain_password_unlocked(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    #[test]
    fn malformed_download_group_metadata_does_not_hide_downloads_or_valid_groups() {
        let root = TempDir::new().unwrap();
        let database = init_at_path(root.path()).unwrap();
        let mut connection = database.lock().unwrap();
        replace_downloads(
            &mut connection,
            r#"[{"id":"file","groupId":"iphone","status":"completed"}]"#,
            false,
        )
        .unwrap();
        connection.execute(
            "INSERT INTO metadata (key, value) VALUES ('download_groups', ?1)",
            [r#"[null,{"id":"iphone","name":"iPhone","destination":"/valid"},{"id":"iphone","name":"duplicate","destination":"/duplicate"}]"#],
        ).unwrap();
        let groups = load_download_groups(&connection).unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].destination, "/valid");
        connection.execute(
            "UPDATE metadata SET value = 'invalid JSON' WHERE key = 'download_groups'",
            [],
        ).unwrap();
        assert!(load_download_groups(&connection).unwrap().is_empty());
        assert!(load_downloads(&connection).unwrap()[0].contains("iphone"));
    }

    #[test]
    fn download_groups_and_member_paths_survive_reopen_independently_of_queues() {
        let root = TempDir::new().unwrap();
        {
            let database = init_at_path(root.path()).unwrap();
            let mut connection = database.lock().unwrap();
            assert!(load_download_groups(&connection).unwrap().is_empty());
            let downloads = json!([
                { "id": "video", "groupId": "iphone", "queueId": "main",
                  "status": "paused", "destination": "/downloads/iPhone" },
                { "id": "archive", "groupId": "iphone", "queueId": "overnight",
                  "status": "queued", "destination": "/projects/iPhone" },
                { "id": "legacy", "queueId": "main", "status": "completed" }
            ]);
            let groups = vec![DownloadGroup {
                id: "iphone".into(),
                name: "iPhone".into(),
                destination: "/external/iPhone".into(),
            }];
            replace_download_state(
                &mut connection, &downloads.to_string(), "[]", Some(groups), false,
            ).unwrap();
            assert!(replace_download_state(
                &mut connection, "[]", "[]", Some(vec![DownloadGroup {
                    id: String::new(), name: "invalid".into(), destination: "/invalid".into(),
                }]), false,
            ).is_err());
        }
        let database = init_at_path(root.path()).unwrap();
        let connection = database.lock().unwrap();
        let groups = load_download_groups(&connection).unwrap();
        assert_eq!(groups[0].destination, "/external/iPhone");
        let records: Vec<Value> = load_downloads(&connection).unwrap().into_iter()
            .map(|row| serde_json::from_str(&row).unwrap()).collect();
        assert_eq!(records.len(), 3);
        let video = records.iter().find(|row| row["id"] == "video").unwrap();
        assert_eq!(video["groupId"], "iphone");
        assert_eq!(video["destination"], "/downloads/iPhone");
        assert_eq!(video["status"], "paused");
        let archive = records.iter().find(|row| row["id"] == "archive").unwrap();
        assert_eq!(archive["groupId"], "iphone");
        assert_eq!(archive["queueId"], "overnight");
        assert_eq!(archive["destination"], "/projects/iPhone");
        let legacy = records.iter().find(|row| row["id"] == "legacy").unwrap();
        assert!(legacy.get("groupId").is_none());
    }

    #[test]
    fn try_lock_never_waits_for_a_busy_database() {
        let root = TempDir::new().unwrap();
        let db = init_at_path(root.path()).unwrap();
        let held = db.lock().unwrap();

        assert!(db.try_lock().is_none());

        drop(held);
        assert!(db.try_lock().is_some());
    }

    #[test]
    fn full_snapshot_repairs_malformed_existing_download_records() {
        let root = TempDir::new().unwrap();
        let db = init_at_path(root.path()).unwrap();
        let mut connection = db.lock().unwrap();
        connection
            .execute(
                "INSERT INTO downloads (id, status, queue_id, data) VALUES ('broken', 'downloading', 'main', 'not-json')",
                [],
            )
            .unwrap();

        replace_downloads(
            &mut connection,
            &json!([{
                "id": "repaired",
                "status": "queued",
                "queueId": "main"
            }])
            .to_string(),
            false,
        )
        .unwrap();

        let rows = load_downloads(&connection).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].contains("repaired"));
    }

    #[test]
    fn removal_jobs_preserve_intent_and_prevent_stale_snapshot_resurrection() {
        let root = TempDir::new().unwrap();
        let db = init_at_path(root.path()).unwrap();
        let mut connection = db.lock().unwrap();
        let original = r#"[{"id":"remove-me","status":"paused","fileName":"payload"},{"id":"keep-me","status":"paused"}]"#;
        replace_downloads(&mut connection, original, false).unwrap();
        connection.execute("INSERT INTO download_removal_jobs VALUES ('remove-me', ?1)",
            [r#"{"id":"remove-me","deleteAssets":true,"phase":"pending","error":null}"#]).unwrap();
        replace_downloads(&mut connection, r#"[{"id":"keep-me","status":"completed"}]"#, false).unwrap();
        assert_eq!(load_downloads(&connection).unwrap().len(), 2);
        mutate_download(&mut connection, "remove-me", false, |row| {
            row.insert("status".into(), json!("completed"));
            Ok(())
        }).unwrap();
        replace_downloads(&mut connection, original, false).unwrap();
        let completed: String = connection.query_row("SELECT status FROM downloads WHERE id='remove-me'", [], |row| row.get(0)).unwrap();
        assert_eq!(completed, "completed");
        connection.execute("DELETE FROM downloads WHERE id='remove-me'", []).unwrap();
        connection.execute("UPDATE download_removal_jobs SET data=?1 WHERE id='remove-me'",
            [r#"{"id":"remove-me","deleteAssets":true,"phase":"completed","error":null}"#]).unwrap();
        replace_downloads(&mut connection, original, false).unwrap();
        let saved = load_downloads(&connection).unwrap();
        assert_eq!(saved.len(), 1);
        assert!(saved[0].contains("keep-me"));
        drop(connection);
        drop(db);
        let reopened = init_at_path(root.path()).unwrap();
        assert_eq!(load_downloads(&reopened.lock().unwrap()).unwrap().len(), 1);
    }

    #[test]
    fn cold_reopen_preserves_normal_torrent_media_and_queue_state() {
        let root = TempDir::new().unwrap();
        let db = init_at_path(root.path()).unwrap();
        let downloads = json!([
            {
                "id": "normal-paused",
                "status": "paused",
                "queueId": "queue-a",
                "url": "https://example.com/file.bin",
                "fileName": "file.bin"
            },
            {
                "id": "torrent-paused",
                "status": "paused",
                "queueId": "queue-a",
                "url": "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
                "fileName": "archive.iso",
                "isTorrent": true
            },
            {
                "id": "media-paused",
                "status": "paused",
                "queueId": "queue-a",
                "url": "https://video.example/watch?id=media",
                "fileName": "video.mp4",
                "isMedia": true,
                "mediaFormatSelector": "bestvideo+bestaudio"
            },
            {
                "id": "normal-interrupted",
                "status": "downloading",
                "queueId": "queue-a",
                "url": "https://example.com/interrupted.bin",
                "fileName": "interrupted.bin"
            }
        ]);
        let queues = json!([{
            "id": "queue-a",
            "name": "Release audit queue",
            "isMain": false
        }]);
        {
            let mut connection = db.lock().unwrap();
            replace_downloads_and_queues(
                &mut connection,
                &downloads.to_string(),
                &queues.to_string(),
                false,
            )
            .unwrap();
        }
        drop(db);

        let reopened = init_at_path(root.path()).unwrap();
        let connection = reopened.lock().unwrap();
        let persisted: Vec<Value> = load_downloads(&connection)
            .unwrap()
            .into_iter()
            .map(|data| serde_json::from_str(&data).unwrap())
            .collect();
        assert_eq!(persisted.len(), 4);
        assert!(persisted.iter().any(|download| {
            download["id"] == "normal-paused"
                && download["status"] == "paused"
                && download["queueId"] == "queue-a"
        }));
        assert!(persisted.iter().any(|download| {
            download["id"] == "torrent-paused"
                && download["status"] == "paused"
                && download["isTorrent"] == true
                && download["queueId"] == "queue-a"
        }));
        assert!(persisted.iter().any(|download| {
            download["id"] == "media-paused"
                && download["status"] == "paused"
                && download["isMedia"] == true
                && download["mediaFormatSelector"] == "bestvideo+bestaudio"
                && download["queueId"] == "queue-a"
        }));
        assert!(persisted.iter().any(|download| {
            download["id"] == "normal-interrupted"
                && download["status"] == "downloading"
                && download["queueId"] == "queue-a"
        }));
        assert!(load_queues(&connection)
            .unwrap()
            .iter()
            .any(|queue| queue.contains("Release audit queue")));
    }

    #[test]
    fn site_login_settings_update_preserves_envelope_without_password() {
        let original = json!({
            "state": {
                "theme": "dark",
                "siteLogins": []
            },
            "version": 3
        })
        .to_string();

        let updated = add_site_login_to_settings(
            &original,
            "login-1",
            "https://example.com/*",
            "nima",
        )
        .unwrap();
        let document: Value = serde_json::from_str(&updated).unwrap();
        assert_eq!(document["state"]["theme"], "dark");
        assert_eq!(document["version"], 3);
        assert_eq!(document["state"]["siteLogins"][0]["id"], "login-1");
        assert_eq!(document["state"]["siteLogins"][0]["username"], "nima");
        assert!(!updated.contains("password"));
    }

    #[test]
    fn site_login_settings_update_rejects_duplicate_ids() {
        let original = json!({
            "state": {
                "siteLogins": [{
                    "id": "login-1",
                    "urlPattern": "https://example.com/*",
                    "username": "old-user"
                }]
            },
            "version": 3
        })
        .to_string();

        let error = add_site_login_to_settings(
            &original,
            "login-1",
            "https://example.com/*",
            "new-user",
        )
        .unwrap_err();
        assert_eq!(error, "site login already exists");
    }

    #[test]
    fn site_login_settings_removal_reports_whether_metadata_changed() {
        let original = json!({
            "state": {
                "siteLogins": [{
                    "id": "login-1",
                    "urlPattern": "https://example.com/*",
                    "username": "nima"
                }]
            },
            "version": 3
        })
        .to_string();

        let (updated, removed) = remove_site_login_from_settings(&original, "login-1").unwrap();
        assert!(removed);
        let document: Value = serde_json::from_str(&updated).unwrap();
        assert!(document["state"]["siteLogins"].as_array().unwrap().is_empty());

        let (unchanged, removed) = remove_site_login_from_settings(&updated, "missing").unwrap();
        assert!(!removed);
        assert_eq!(unchanged, updated);
    }

    #[test]
    fn site_login_ids_cannot_alias_the_pairing_token_or_hide_whitespace() {
        assert_eq!(validate_site_login_id("login-1").unwrap(), "login-1");
        assert!(validate_site_login_id(" extension-pairing-token").is_err());
        assert!(validate_site_login_id("extension-pairing-token ").is_err());
        assert!(validate_site_login_id(" login-1").is_err());
    }

    #[test]
    fn migrates_v0_database_and_creates_backup() {
        let temp = TempDir::new().unwrap();
        let path = temp.path().join(DATABASE_NAME);
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(
                "
                CREATE TABLE downloads (
                    id TEXT PRIMARY KEY,
                    status TEXT NOT NULL,
                    queue_id TEXT NOT NULL,
                    data TEXT NOT NULL
                );
                CREATE TABLE settings (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE queues (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                INSERT INTO downloads VALUES (
                    'one', 'queued', 'main',
                    '{\"id\":\"one\",\"status\":\"queued\",\"queueId\":\"main\"}'
                );
                ",
            )
            .unwrap();
        drop(connection);

        let state = init_at_path(temp.path()).unwrap();
        let connection = state.lock().unwrap();
        let version: i64 = connection
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, CURRENT_SCHEMA_VERSION);
        assert!(!column_is_not_null(&connection, "downloads", "queue_id").unwrap());
        assert_eq!(load_downloads(&connection).unwrap().len(), 1);
        assert!(fs::read_dir(temp.path()).unwrap().flatten().any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("firelink.sqlite.backup-schema-v0-")
        }));
    }

    #[test]
    fn migrates_v1_database_and_creates_backup() {
        let temp = TempDir::new().unwrap();
        let path = temp.path().join(DATABASE_NAME);
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(
                "
                CREATE TABLE downloads (
                    id TEXT PRIMARY KEY,
                    status TEXT NOT NULL,
                    queue_id TEXT,
                    data TEXT NOT NULL
                );
                CREATE TABLE settings (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE queues (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE download_ownership (
                    id TEXT PRIMARY KEY,
                    primary_path TEXT NOT NULL
                );
                INSERT INTO download_ownership VALUES ('download-1', '/downloads/file.bin');
                PRAGMA user_version = 1;
                ",
            )
            .unwrap();
        drop(connection);

        let state = init_at_path(temp.path()).unwrap();
        let connection = state.lock().unwrap();
        let version: i64 = connection
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, CURRENT_SCHEMA_VERSION);
        assert!(table_exists(&connection, "download_owned_paths").unwrap());
        assert!(table_exists(&connection, "download_removal_paths").unwrap());
        assert_eq!(
            load_ownership(&connection).unwrap(),
            vec![(
                "download-1".to_string(),
                "/downloads/file.bin".to_string(),
                vec!["/downloads/file.bin".to_string()]
            )]
        );
        assert!(fs::read_dir(temp.path()).unwrap().flatten().any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("firelink.sqlite.backup-schema-v1-")
        }));
    }

    #[cfg(unix)]
    #[test]
    fn refuses_to_open_a_database_symlink() {
        use std::os::unix::fs::symlink;

        let temp = TempDir::new().unwrap();
        let target = temp.path().join("outside.sqlite");
        symlink(&target, temp.path().join(DATABASE_NAME)).unwrap();

        let result = init_at_path(temp.path());
        let error = result.err().expect("database symlink must fail closed");
        assert!(error.contains("symbolic link"));
        assert!(!target.exists());
    }

    #[cfg(unix)]
    #[test]
    fn ignores_symlinked_legacy_backup_candidates() {
        use std::os::unix::fs::symlink;

        let temp = TempDir::new().unwrap();
        let source = temp.path().join(LEGACY_STORE_NAME);
        let outside = temp.path().join("outside-store.bin");
        let linked_backup = temp
            .path()
            .join("store.bin.backup-legacy-import-attacker");
        fs::write(&source, b"trusted-source").unwrap();
        fs::write(&outside, b"outside-content").unwrap();
        symlink(&outside, &linked_backup).unwrap();

        let backup = backup_file(&source, "legacy-import").unwrap();
        assert_ne!(backup, linked_backup);
        assert!(fs::symlink_metadata(&backup).unwrap().is_file());
        assert_eq!(fs::read(&backup).unwrap(), b"trusted-source");
        assert_eq!(fs::read(&outside).unwrap(), b"outside-content");
    }

    #[test]
    fn portable_migration_does_not_create_raw_schema_backup() {
        let temp = TempDir::new().unwrap();
        let path = temp.path().join(DATABASE_NAME);
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(
                "
                CREATE TABLE downloads (
                    id TEXT PRIMARY KEY,
                    status TEXT NOT NULL,
                    queue_id TEXT NOT NULL,
                    data TEXT NOT NULL
                );
                CREATE TABLE settings (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE queues (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                INSERT INTO downloads VALUES (
                    'one', 'queued', 'main',
                    '{\"id\":\"one\",\"status\":\"queued\",\"password\":\"secret\"}'
                );
                ",
            )
            .unwrap();
        drop(connection);

        let state = init_at_path_internal(temp.path(), true).unwrap();
        let connection = state.lock().unwrap();
        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert!(saved.get("password").is_none());
        assert!(!fs::read_dir(temp.path()).unwrap().flatten().any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("firelink.sqlite.backup-schema-v0-")
        }));
    }

    #[test]
    fn imports_legacy_bundle_store_with_pending_token_for_deferred_migration() {
        let root = TempDir::new().unwrap();
        let current = root.path().join("com.nimbold.firelink");
        let legacy = root.path().join(LEGACY_BUNDLE_IDENTIFIER);
        fs::create_dir_all(&legacy).unwrap();
        let store = json!({
            "settings": json!({
                "state": {
                    "theme": "dark",
                    "extensionPairingToken": "legacy-secret"
                },
                "version": 0
            }).to_string(),
            "download_queue": [{
                "id": "download-1",
                "status": "ready",
                "url": "https://example.com/file",
                "fileName": "file",
                "category": "Other",
                "dateAdded": ""
            }],
            "queues": [{
                "id": "main",
                "name": "Main Queue",
                "isMain": true
            }]
        });
        fs::write(
            legacy.join(LEGACY_STORE_NAME),
            serde_json::to_vec(&store).unwrap(),
        )
        .unwrap();

        let state = init_at_path(&current).unwrap();
        let connection = state.lock().unwrap();
        assert_eq!(load_downloads(&connection).unwrap().len(), 1);
        assert_eq!(load_queues(&connection).unwrap().len(), 1);
        let settings = load_settings(&connection).unwrap().unwrap();
        assert!(settings.contains("\"theme\":\"dark\""));
        assert!(settings.contains("legacy-secret"));
        let backup = fs::read_dir(&legacy)
            .unwrap()
            .flatten()
            .find(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("store.bin.backup-legacy-import-")
            })
            .expect("legacy import should retain a sanitized backup");
        assert!(!fs::read_to_string(backup.path())
            .unwrap()
            .contains("legacy-secret"));
        assert!(!fs::read_to_string(legacy.join(LEGACY_STORE_NAME))
            .unwrap()
            .contains("legacy-secret"));
    }

    #[test]
    fn portable_import_sanitizes_legacy_source_after_success() {
        let root = TempDir::new().unwrap();
        let current = root.path().join("com.nimbold.firelink");
        let legacy = root.path().join(LEGACY_BUNDLE_IDENTIFIER);
        fs::create_dir_all(&legacy).unwrap();
        let store_path = legacy.join(LEGACY_STORE_NAME);
        let store = json!({
            "settings": json!({"state": {"theme": "dark"}}).to_string(),
            "download_queue": [{
                "id": "download-1",
                "status": "queued",
                "url": "https://example.com/file",
                "password": "legacy-secret"
            }],
            "queues": []
        });
        fs::write(&store_path, serde_json::to_vec(&store).unwrap()).unwrap();

        let state = init_at_path_internal(&current, true).unwrap();
        let connection = state.lock().unwrap();
        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert!(saved.get("password").is_none());
        let sanitized_store = fs::read_to_string(&store_path).unwrap();
        assert!(!sanitized_store.contains("legacy-secret"));
    }

    #[test]
    fn imports_legacy_bundle_sqlite_database() {
        let root = TempDir::new().unwrap();
        let current = root.path().join("com.nimbold.firelink");
        let legacy = root.path().join(LEGACY_BUNDLE_IDENTIFIER);
        fs::create_dir_all(&legacy).unwrap();
        let legacy_path = legacy.join(DATABASE_NAME);
        let connection = Connection::open(&legacy_path).unwrap();
        connection
            .execute_batch(
                "
                CREATE TABLE downloads (
                    id TEXT PRIMARY KEY,
                    status TEXT NOT NULL,
                    queue_id TEXT NOT NULL,
                    data TEXT NOT NULL
                );
                CREATE TABLE settings (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE queues (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                INSERT INTO downloads VALUES (
                    'legacy-download', 'queued', 'legacy-main',
                    '{\"id\":\"legacy-download\",\"status\":\"queued\",\"queueId\":\"legacy-main\"}'
                );
                INSERT INTO queues VALUES (
                    'legacy-main',
                    '{\"id\":\"legacy-main\",\"name\":\"Legacy Main\",\"isMain\":true}'
                );
                INSERT INTO settings VALUES (
                    1,
                    '{\"state\":{\"theme\":\"nord\",\"extensionPairingToken\":\"legacy-sqlite-secret\"},\"version\":0}'
                );
                ",
            )
            .unwrap();
        drop(connection);

        let state = init_at_path(&current).unwrap();
        let connection = state.lock().unwrap();
        assert_eq!(load_downloads(&connection).unwrap().len(), 1);
        assert_eq!(load_queues(&connection).unwrap().len(), 1);
        let settings = load_settings(&connection).unwrap().unwrap();
        assert!(settings.contains("\"nord\""));
        assert!(settings.contains("legacy-sqlite-secret"));
        let backup = fs::read_dir(&legacy)
            .unwrap()
            .flatten()
            .find(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("firelink.sqlite.backup-legacy-import-")
            })
            .unwrap();
        let backup_connection = Connection::open(backup.path()).unwrap();
        let backup_settings: String = backup_connection
            .query_row("SELECT data FROM settings WHERE id = 1", [], |row| row.get(0))
            .unwrap();
        assert!(!backup_settings.contains("legacy-sqlite-secret"));
        drop(backup_connection);
        let source_connection = Connection::open(legacy.join(DATABASE_NAME)).unwrap();
        let source_settings: String = source_connection
            .query_row("SELECT data FROM settings WHERE id = 1", [], |row| row.get(0))
            .unwrap();
        assert!(!source_settings.contains("legacy-sqlite-secret"));
    }

    #[test]
    fn portable_download_persistence_removes_transfer_secrets() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let data = json!([{
            "id": "download-1",
            "status": "queued",
            "queueId": "main",
            "url": "https://user:secret@example.com/file?token=secret#fragment",
            "password": "secret",
            "cookies": "session=secret",
            "headers": "Authorization: Bearer secret",
            "mirrors": "https://user:secret@example.com/mirror",
            "proxy": "http://user:secret@example.com:8080",
            "torrentTrackers": "https://tracker.example/announce?passkey=secret",
            "torrentExcludeTrackers": "https://tracker.example/exclude?passkey=secret"
        }])
        .to_string();

        replace_downloads(&mut connection, &data, true).unwrap();

        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert_eq!(saved["url"], "https://example.com/file");
        assert_eq!(saved["status"], "failed");
        assert_eq!(saved["resumable"], false);
        assert!(!saved.to_string().contains("secret"));
        for key in ["password", "cookies", "headers", "mirrors", "proxy"] {
            assert!(saved.get(key).is_none(), "portable data retained {key}");
        }
        assert_eq!(saved["torrentTrackers"], "https://tracker.example/announce");
        assert_eq!(saved["torrentExcludeTrackers"], "https://tracker.example/exclude");
    }

    #[test]
    fn portable_download_persistence_keeps_sanitized_safe_browser_context() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let data = json!([{
            "id": "download-safe-headers",
            "status": "queued",
            "queueId": "main",
            "url": "https://example.com/file",
            "headers": "Referer: https://example.com/page\nUser-Agent: Firelink-Test"
        }])
        .to_string();

        replace_downloads(&mut connection, &data, true).unwrap();

        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert_eq!(saved["status"], "queued");
        assert_ne!(saved.get("resumable"), Some(&Value::Bool(false)));
        assert_eq!(
            saved["headers"],
            "Referer: https://example.com/page\nUser-Agent: Firelink-Test"
        );
    }

    #[test]
    fn portable_download_persistence_rejects_sensitive_referer_context() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let data = json!([{
            "id": "download-sensitive-referer",
            "status": "queued",
            "queueId": "main",
            "url": "https://example.com/file",
            "headers": "Referer: https://example.com/page?token=secret#fragment"
        }])
        .to_string();

        replace_downloads(&mut connection, &data, true).unwrap();

        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert_eq!(saved["status"], "failed");
        assert_eq!(saved["resumable"], false);
        assert_eq!(saved["headers"], "Referer: https://example.com/page");
        assert!(!saved.to_string().contains("secret"));
    }

    #[test]
    fn portable_download_persistence_rejects_unknown_header_context() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let data = json!([{
            "id": "download-unknown-header",
            "status": "queued",
            "queueId": "main",
            "url": "https://example.com/file",
            "headers": "X-Request-Signature:"
        }])
        .to_string();

        replace_downloads(&mut connection, &data, true).unwrap();

        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert_eq!(saved["status"], "failed");
        assert_eq!(saved["resumable"], false);
        assert!(saved.get("headers").is_none());
    }

    #[test]
    fn portable_torrent_persistence_strips_metadata_credentials_without_blocking_restart() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let data = json!([{
            "id": "torrent-browser-context",
            "status": "queued",
            "queueId": "main",
            "isTorrent": true,
            "url": "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
            "password": "metadata-only-secret",
            "cookies": "session=metadata-only",
            "headers": "User-Agent: Browser"
        }])
        .to_string();

        replace_downloads(&mut connection, &data, true).unwrap();

        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert_eq!(saved["status"], "queued");
        assert_ne!(saved.get("resumable"), Some(&Value::Bool(false)));
        assert!(saved.get("password").is_none());
        assert!(saved.get("cookies").is_none());
        assert!(saved.get("headers").is_none());
        assert!(!saved.to_string().contains("metadata-only-secret"));
    }

    #[test]
    fn download_state_commit_is_atomic_across_downloads_and_queues() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        replace_downloads(
            &mut connection,
            &json!([{
                "id": "old-download",
                "status": "paused",
                "queueId": "old-queue"
            }])
            .to_string(),
            false,
        )
        .unwrap();
        replace_queues(
            &mut connection,
            &json!([{
                "id": "old-queue",
                "name": "Old Queue",
                "isMain": true
            }])
            .to_string(),
        )
        .unwrap();

        let result = replace_downloads_and_queues(
            &mut connection,
            &json!([{
                "id": "new-download",
                "status": "queued",
                "queueId": "new-queue"
            }])
            .to_string(),
            &json!([{
                "name": "missing-id"
            }])
            .to_string(),
            false,
        );
        assert!(result.is_err());
        assert!(load_downloads(&connection).unwrap()[0].contains("old-download"));
        assert!(load_queues(&connection).unwrap()[0].contains("old-queue"));

        replace_downloads_and_queues(
            &mut connection,
            &json!([{
                "id": "new-download",
                "status": "queued",
                "queueId": "new-queue"
            }])
            .to_string(),
            &json!([{
                "id": "new-queue",
                "name": "New Queue",
                "isMain": true
            }])
            .to_string(),
            false,
        )
        .unwrap();
        assert!(load_downloads(&connection).unwrap()[0].contains("new-download"));
        assert!(load_queues(&connection).unwrap()[0].contains("new-queue"));
    }

    #[test]
    fn shutdown_terminal_journal_prevents_requeue_after_final_frontend_flush_failure() {
        let root = TempDir::new().unwrap();
        let database = init_at_path(root.path()).unwrap();
        {
            let mut connection = database.lock().unwrap();
            replace_downloads(
                &mut connection,
                &json!([{
                    "id": "completed-during-shutdown",
                    "status": "downloading",
                    "queueId": "main",
                    "downloadedBytes": 900,
                    "totalBytes": 1000
                }])
                .to_string(),
                false,
            )
            .unwrap();
            // The native lifecycle observed completion, but the simulated
            // final frontend flush times out and leaves the earlier active
            // snapshot untouched.
            record_shutdown_terminal(&mut connection, "completed-during-shutdown", 42).unwrap();
            let journal_generation: String = connection
                .query_row(
                    "SELECT lifecycle_generation FROM shutdown_terminal_journal WHERE id = ?1",
                    params!["completed-during-shutdown"],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(journal_generation, "42");
        }
        drop(database);

        let restarted = init_at_path(root.path()).unwrap();
        let connection = restarted.lock().unwrap();
        let rows = load_downloads(&connection).unwrap();
        let row: Value = serde_json::from_str(&rows[0]).unwrap();
        assert_eq!(row["status"], "completed");
        assert_eq!(row["downloadedBytes"], 1000);
        assert_eq!(row["fraction"], 1.0);
        assert_eq!(row["speed"], "0 B/s");
        assert_eq!(row["eta"], "-");
        assert!(row.get("lastError").is_none());
        let journal_entries: i64 = connection
            .query_row("SELECT COUNT(*) FROM shutdown_terminal_journal", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journal_entries, 0);
    }

    #[test]
    fn failed_shutdown_terminal_journal_commit_is_not_reported_as_success() {
        let root = TempDir::new().unwrap();
        let database = init_at_path(root.path()).unwrap();
        let mut connection = database.lock().unwrap();
        connection
            .execute_batch(
                "
                CREATE TRIGGER reject_shutdown_terminal_journal
                BEFORE INSERT ON shutdown_terminal_journal
                BEGIN
                    SELECT RAISE(ABORT, 'simulated journal failure');
                END;
                ",
            )
            .unwrap();

        assert!(record_shutdown_terminal(&mut connection, "download-1", 7).is_err());
        let journal_entries: i64 = connection
            .query_row("SELECT COUNT(*) FROM shutdown_terminal_journal", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journal_entries, 0);
    }

    #[test]
    fn failed_journal_fallback_requires_the_index_and_document_to_be_completed() {
        let root = TempDir::new().unwrap();
        let database = init_at_path(root.path()).unwrap();
        let mut connection = database.lock().unwrap();
        replace_downloads(
            &mut connection,
            &json!([
                { "id": "completed", "status": "completed", "queueId": "main" },
                { "id": "active", "status": "downloading", "queueId": "main" },
                { "id": "mismatched", "status": "completed", "queueId": "main" }
            ])
            .to_string(),
            false,
        )
        .unwrap();
        connection
            .execute(
                "UPDATE downloads SET data = ?1 WHERE id = ?2",
                params![json!({ "id": "mismatched", "status": "downloading" }).to_string(), "mismatched"],
            )
            .unwrap();

        assert!(is_download_durably_completed(&connection, "completed").unwrap());
        assert!(!is_download_durably_completed(&connection, "active").unwrap());
        assert!(!is_download_durably_completed(&connection, "mismatched").unwrap());
        assert!(!is_download_durably_completed(&connection, "missing").unwrap());
    }

    #[test]
    fn new_download_lifecycle_clears_a_prior_shutdown_completion_record() {
        let root = TempDir::new().unwrap();
        let database = init_at_path(root.path()).unwrap();
        let mut connection = database.lock().unwrap();
        record_shutdown_terminal(&mut connection, "redownload", 5).unwrap();
        clear_shutdown_terminal(&mut connection, "redownload").unwrap();

        let journal_entries: i64 = connection
            .query_row("SELECT COUNT(*) FROM shutdown_terminal_journal", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journal_entries, 0);
    }

    #[test]
    fn shutdown_terminal_recovery_retains_journal_if_row_recovery_fails() {
        let root = TempDir::new().unwrap();
        let database = init_at_path(root.path()).unwrap();
        let mut connection = database.lock().unwrap();
        connection
            .execute(
                "INSERT INTO downloads (id, status, queue_id, data) VALUES ('broken', 'downloading', 'main', 'not-json')",
                [],
            )
            .unwrap();
        record_shutdown_terminal(&mut connection, "broken", 1).unwrap();

        assert!(recover_shutdown_terminal_journal(&mut connection).is_err());
        let journal_entries: i64 = connection
            .query_row("SELECT COUNT(*) FROM shutdown_terminal_journal", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journal_entries, 1);
        let status: String = connection
            .query_row("SELECT status FROM downloads WHERE id = 'broken'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(status, "downloading");
    }

    #[test]
    fn native_download_mutation_keeps_object_records_and_unrelated_rows_unchanged() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        replace_downloads(
            &mut connection,
            &json!([
                {
                    "id": "torrent-1",
                    "status": "paused",
                    "queueId": "main",
                    "torrentUploadedBytes": 1
                },
                {
                    "id": "unrelated",
                    "status": "queued",
                    "queueId": "secondary",
                    "customMarker": {"revision": 7}
                }
            ])
            .to_string(),
            false,
        )
        .unwrap();
        let unrelated_before = load_downloads(&connection).unwrap()[1].clone();

        mutate_download(&mut connection, "torrent-1", false, |object| {
            object.insert("torrentUploadedBytes".to_string(), json!(99));
            Ok(())
        })
        .unwrap();

        let saved = load_downloads(&connection).unwrap();
        assert_eq!(saved[1], unrelated_before);
        for record in &saved {
            let value: Value = serde_json::from_str(record).unwrap();
            assert!(value.is_object());
            assert!(required_string(&value, "id").is_ok());
            assert!(required_string(&value, "status").is_ok());
        }
        let target: Value = serde_json::from_str(&saved[0]).unwrap();
        assert_eq!(target["torrentUploadedBytes"], 99);

        let changes_before = connection.total_changes();
        mutate_download(&mut connection, "torrent-1", false, |object| {
            object.insert("torrentUploadedBytes".to_string(), json!(99));
            Ok(())
        })
        .unwrap();
        assert_eq!(connection.total_changes(), changes_before);
    }

    #[test]
    fn native_download_mutation_rolls_back_on_malformed_unrelated_row() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        replace_downloads(
            &mut connection,
            &json!([{
                "id": "torrent-1",
                "status": "paused",
                "torrentUploadedBytes": 1
            }])
            .to_string(),
            false,
        )
        .unwrap();
        connection
            .execute(
                "INSERT INTO downloads (id, status, data) VALUES (?1, ?2, ?3)",
                params!["broken", "queued", "\"double-encoded\""],
            )
            .unwrap();
        let target_before = load_downloads(&connection).unwrap()[0].clone();

        let error = mutate_download(&mut connection, "torrent-1", false, |object| {
            object.insert("torrentUploadedBytes".to_string(), json!(99));
            Ok(())
        })
        .unwrap_err();

        assert!(error.contains("persisted item is missing 'id'"));
        assert_eq!(load_downloads(&connection).unwrap()[0], target_before);
    }

    #[test]
    fn native_download_mutation_rolls_back_closure_errors_and_rejects_missing_targets() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        replace_downloads(
            &mut connection,
            &json!([{"id": "torrent-1", "status": "paused"}]).to_string(),
            false,
        )
        .unwrap();
        let before = load_downloads(&connection).unwrap()[0].clone();

        let error = mutate_download(&mut connection, "torrent-1", false, |object| {
            object.insert("status".to_string(), json!("queued"));
            Err::<(), _>("mutation rejected".to_string())
        })
        .unwrap_err();
        assert_eq!(error, "mutation rejected");
        assert_eq!(load_downloads(&connection).unwrap()[0], before);

        let missing = mutate_download(&mut connection, "missing", false, |_| Ok(()))
            .unwrap_err();
        assert_eq!(missing, "download is no longer persisted");
    }

    #[test]
    fn media_checkpoint_invalidation_is_durable_and_scoped_to_unfinished_media() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        replace_downloads(
            &mut connection,
            &json!([
                {
                    "id": "active-media",
                    "status": "downloading",
                    "isMedia": true,
                    "fraction": 0.6,
                    "downloadedBytes": 600,
                    "totalBytes": 1000,
                    "totalIsEstimate": true,
                    "size": "~1 KB"
                },
                {
                    "id": "active-normal",
                    "status": "downloading",
                    "fraction": 0.6,
                    "downloadedBytes": 600,
                    "totalBytes": 1000
                },
                {
                    "id": "completed-media",
                    "status": "completed",
                    "isMedia": true,
                    "fraction": 1.0,
                    "downloadedBytes": 1000,
                    "totalBytes": 1000,
                    "size": "1 KB"
                }
            ])
            .to_string(),
            false,
        )
        .unwrap();

        assert_eq!(
            invalidate_media_progress_checkpoint(&mut connection, "active-media", false).unwrap(),
            Some("1".to_string())
        );
        assert_eq!(
            media_progress_checkpoint_epoch(&connection, "active-media").unwrap(),
            Some("1".to_string())
        );
        assert_eq!(
            media_progress_checkpoint_epoch(&connection, "active-normal").unwrap(),
            None
        );

        let records = load_downloads(&connection).unwrap();
        let documents = records
            .iter()
            .map(|record| serde_json::from_str::<Value>(record).unwrap())
            .collect::<Vec<_>>();
        let media = documents.iter().find(|item| item["id"] == "active-media").unwrap();
        assert!(media.get("fraction").is_none());
        assert!(media.get("downloadedBytes").is_none());
        assert!(media.get("totalBytes").is_none());
        assert!(media.get("totalIsEstimate").is_none());
        assert!(media.get("size").is_none());
        let normal = documents.iter().find(|item| item["id"] == "active-normal").unwrap();
        assert_eq!(normal["downloadedBytes"], 600);
        let completed = documents.iter().find(|item| item["id"] == "completed-media").unwrap();
        assert_eq!(completed["fraction"], 1.0);
        assert_eq!(completed["downloadedBytes"], 1000);
    }

    #[test]
    fn stale_media_snapshot_cannot_restore_checkpoint_after_native_invalidation() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let active = json!({
            "id": "active-media",
            "status": "downloading",
            "isMedia": true,
            "progressCheckpointEpoch": "0",
            "fraction": 0.6,
            "downloadedBytes": 600,
            "totalBytes": 1000,
            "totalIsEstimate": true,
            "size": "~1 KB"
        });
        replace_downloads(&mut connection, &json!([active]).to_string(), false).unwrap();

        assert_eq!(
            invalidate_media_progress_checkpoint(&mut connection, "active-media", false).unwrap(),
            Some("1".to_string())
        );

        // This is a renderer snapshot serialized before the native cleanup
        // committed its invalidation, but delivered afterward.
        let stale_snapshot = json!({
            "id": "active-media",
            "status": "downloading",
            "isMedia": true,
            "progressCheckpointEpoch": "0",
            "fraction": 0.8,
            "downloadedBytes": 800,
            "totalBytes": 1000,
            "totalIsEstimate": true,
            "size": "~1 KB"
        });
        replace_downloads(&mut connection, &json!([stale_snapshot]).to_string(), false).unwrap();
        let record = load_downloads(&connection).unwrap().remove(0);
        let stored: Value = serde_json::from_str(&record).unwrap();
        assert_eq!(stored["progressCheckpointEpoch"], "1");
        assert!(stored.get("fraction").is_none());
        assert!(stored.get("downloadedBytes").is_none());
        assert!(stored.get("totalBytes").is_none());
        assert!(stored.get("totalIsEstimate").is_none());
        assert!(stored.get("size").is_none());

        // A later checkpoint explicitly carrying the current native epoch is
        // allowed through the same replacement path.
        let current_snapshot = json!({
            "id": "active-media",
            "status": "downloading",
            "isMedia": true,
            "progressCheckpointEpoch": "1",
            "fraction": 0.2,
            "downloadedBytes": 200,
            "totalBytes": 1000,
            "totalIsEstimate": false
        });
        replace_downloads(&mut connection, &json!([current_snapshot]).to_string(), false).unwrap();
        let record = load_downloads(&connection).unwrap().remove(0);
        let stored: Value = serde_json::from_str(&record).unwrap();
        assert_eq!(stored["progressCheckpointEpoch"], "1");
        assert_eq!(stored["fraction"], 0.2);
        assert_eq!(stored["downloadedBytes"], 200);

        // A future epoch is not renderer authority and fails closed too.
        let future_snapshot = json!({
            "id": "active-media",
            "status": "downloading",
            "isMedia": true,
            "progressCheckpointEpoch": "2",
            "fraction": 0.9,
            "downloadedBytes": 900,
            "totalBytes": 1000
        });
        replace_downloads(&mut connection, &json!([future_snapshot]).to_string(), false).unwrap();
        let record = load_downloads(&connection).unwrap().remove(0);
        let stored: Value = serde_json::from_str(&record).unwrap();
        assert_eq!(stored["progressCheckpointEpoch"], "1");
        assert!(stored.get("fraction").is_none());
        assert!(stored.get("downloadedBytes").is_none());
    }

    #[test]
    fn malformed_media_checkpoint_epoch_clears_old_progress_and_recovers() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        connection
            .execute(
                "INSERT INTO downloads (id, status, queue_id, data) VALUES ('active-media', 'downloading', 'main', ?1)",
                [json!({
                    "id": "active-media",
                    "status": "downloading",
                    "isMedia": true,
                    "progressCheckpointEpoch": "invalid",
                    "fraction": 0.8,
                    "downloadedBytes": 800,
                    "totalBytes": 1000
                })
                .to_string()],
            )
            .unwrap();

        let stale_snapshot = json!({
            "id": "active-media",
            "status": "downloading",
            "isMedia": true,
            "fraction": 0.9,
            "downloadedBytes": 900,
            "totalBytes": 1000
        });
        replace_downloads(&mut connection, &json!([stale_snapshot]).to_string(), false).unwrap();

        let stored: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert_eq!(stored["progressCheckpointEpoch"], "1");
        assert!(stored.get("fraction").is_none());
        assert!(stored.get("downloadedBytes").is_none());
        assert_eq!(
            media_progress_checkpoint_epoch(&connection, "active-media").unwrap(),
            Some("1".to_string())
        );
    }

    #[test]
    fn native_download_mutation_applies_portable_redaction_at_commit() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        replace_downloads(
            &mut connection,
            &json!([{
                "id": "torrent-1",
                "status": "paused",
                "url": "https://example.test/file",
                "password": "secret",
                "lastErrorKind": "nameResolution"
            }])
            .to_string(),
            false,
        )
        .unwrap();

        mutate_download(&mut connection, "torrent-1", true, |object| {
            object.insert("torrentUploadedBytes".to_string(), json!(9));
            Ok(())
        })
        .unwrap();

        let saved: Value =
            serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert_eq!(saved["torrentUploadedBytes"], 9);
        assert!(saved.get("password").is_none());
        assert_eq!(saved["status"], "failed");
        assert_eq!(saved["resumable"], false);
        assert!(saved.get("lastErrorKind").is_none());
    }

    #[test]
    fn native_download_mutation_drops_live_error_metadata_in_standard_mode() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        replace_downloads(
            &mut connection,
            &json!([{
                "id": "download-live-metadata",
                "status": "paused"
            }])
            .to_string(),
            false,
        )
        .unwrap();

        mutate_download(&mut connection, "download-live-metadata", false, |object| {
            object.insert("status".to_string(), json!("queued"));
            object.insert("lastErrorKind".to_string(), json!("nameResolution"));
            object.insert("lastResolverFallback".to_string(), json!(true));
            Ok(())
        })
        .unwrap();

        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert!(saved.get("lastErrorKind").is_none());
        assert!(saved.get("lastResolverFallback").is_none());
    }

    #[test]
    fn portable_download_persistence_drops_malformed_tracker_fields() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let data = json!([{
            "id": "download-malformed-trackers",
            "status": "queued",
            "queueId": "main",
            "url": "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
            "torrentTrackers": { "token": "secret" },
            "torrentExcludeTrackers": { "token": "secret" }
        }])
        .to_string();

        replace_downloads(&mut connection, &data, true).unwrap();

        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert!(saved.get("torrentTrackers").is_none());
        assert!(saved.get("torrentExcludeTrackers").is_none());
        assert_eq!(saved["status"], "failed");
        assert_eq!(saved["resumable"], false);
        assert!(!saved.to_string().contains("secret"));
    }

    #[test]
    fn portable_download_persistence_keeps_wildcard_tracker_exclusion() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let data = json!([{
            "id": "download-wildcard-exclusion",
            "status": "queued",
            "queueId": "main",
            "url": "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
            "torrentExcludeTrackers": "*"
        }])
        .to_string();

        replace_downloads(&mut connection, &data, true).unwrap();

        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert_eq!(saved["torrentExcludeTrackers"], "*");
    }

    #[test]
    fn portable_download_persistence_drops_invalid_tracker_urls() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let data = json!([{
            "id": "download-invalid-trackers",
            "status": "queued",
            "queueId": "main",
            "url": "https://example.com/file.bin",
            "torrentTrackers": "ftp://tracker.example/announce",
            "torrentExcludeTrackers": "ftp://tracker.example/announce"
        }])
        .to_string();

        replace_downloads(&mut connection, &data, true).unwrap();

        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert!(saved.get("torrentTrackers").is_none());
        assert!(saved.get("torrentExcludeTrackers").is_none());
        assert_eq!(saved["status"], "failed");
        assert_eq!(saved["resumable"], false);
    }

    #[test]
    fn portable_download_persistence_marks_context_dependent_queue_items_unresumable() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let data = json!([{
            "id": "download-context",
            "status": "queued",
            "queueId": "main",
            "url": "https://example.com/file",
            "headers": "Authorization: Bearer secret"
        }])
        .to_string();

        replace_downloads(&mut connection, &data, true).unwrap();

        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert_eq!(saved["url"], "https://example.com/file");
        assert_eq!(saved["status"], "failed");
        assert_eq!(saved["resumable"], false);
        assert_eq!(
            saved["lastError"],
            "Portable mode removed credentials or transfer settings from this persisted download; add it again to resume."
        );
        assert!(saved.get("headers").is_none());
    }

    #[test]
    fn portable_magnet_persistence_keeps_identity_but_does_not_resume_after_tracker_removal() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let data = json!([{
            "id": "magnet-download",
            "status": "queued",
            "queueId": "main",
            "url": "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Example%20Torrent&tr=https%3A%2F%2Ftracker.invalid%2Fsecret"
        }])
        .to_string();

        replace_downloads(&mut connection, &data, true).unwrap();

        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert_eq!(saved["url"], "magnet:?xt=urn%3Abtih%3A0123456789abcdef0123456789abcdef01234567&dn=Example+Torrent");
        assert_eq!(saved["status"], "failed");
        assert_eq!(saved["resumable"], false);
        assert!(!saved.to_string().contains("tracker.invalid"));
        assert!(!saved.to_string().contains("secret"));
    }

    #[test]
    fn portable_download_persistence_redacts_error_secrets_but_preserves_safe_errors_and_standard_details() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let data = json!([
            {
                "id": "download-secret-error",
                "status": "failed",
                "queueId": "main",
                "url": "https://example.com/file",
                "lastError": "HTTP 500 for https://example.com/file?token=PORTABLE_TEST_QUERY_TOKEN"
            },
            {
                "id": "download-safe-error",
                "status": "failed",
                "queueId": "main",
                "url": "https://example.com/other-file",
                "lastError": "connection refused"
            }
        ])
        .to_string();

        replace_downloads(&mut connection, &data, true).unwrap();

        let saved = load_downloads(&connection).unwrap();
        let secret_error: Value = serde_json::from_str(&saved[0]).unwrap();
        let safe_error: Value = serde_json::from_str(&saved[1]).unwrap();
        assert!(!secret_error
            .to_string()
            .contains("PORTABLE_TEST_QUERY_TOKEN"));
        assert_eq!(safe_error["lastError"], "connection refused");

        replace_downloads(&mut connection, &data, false).unwrap();
        let standard: Value =
            serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert!(standard.to_string().contains("PORTABLE_TEST_QUERY_TOKEN"));
    }

    #[test]
    fn standard_pairing_token_is_stripped_from_settings_documents() {
        let input = json!({
            "state": {
                "theme": "dark",
                "extensionPairingToken": "redacted-pairing-token"
            },
            "version": 3
        })
        .to_string();

        let stripped = strip_pairing_token_from_settings(&input).unwrap();
        assert!(!stripped.contains("redacted-pairing-token"));
        assert!(stripped.contains("\"theme\":\"dark\""));
    }

    #[test]
    fn pending_legacy_pairing_token_survives_standard_settings_save() {
        let existing = json!({
            "state": { "theme": "dark", "extensionPairingToken": "pending-token" },
            "version": 3
        })
        .to_string();
        let incoming = json!({
            "state": { "theme": "light" },
            "version": 3
        })
        .to_string();

        let sanitized = strip_pairing_token_from_settings(&incoming).unwrap();
        let preserved = preserve_legacy_pairing_token(Some(&existing), &sanitized).unwrap();

        assert!(preserved.contains("pending-token"));
        assert!(preserved.contains("\"theme\":\"light\""));
    }

    #[test]
    fn reading_legacy_pairing_token_does_not_remove_it_before_migration() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let connection = state.lock().unwrap();
        save_settings(
            &connection,
            &json!({
                "state": { "extensionPairingToken": "redacted-legacy-token" },
                "version": 3
            })
            .to_string(),
        )
        .unwrap();

        assert_eq!(
            read_pairing_token_from_settings(&connection)
                .unwrap()
                .as_deref(),
            Some("redacted-legacy-token")
        );
        assert!(load_settings(&connection)
            .unwrap()
            .unwrap()
            .contains("redacted-legacy-token"));

        remove_pairing_token_from_settings(&connection).unwrap();
        assert!(!load_settings(&connection)
            .unwrap()
            .unwrap()
            .contains("redacted-legacy-token"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn pairing_token_migration_and_initialization_preserve_credentials_on_read_denial() {
        use keyring_core::{mock, Error};

        struct RestoreDefaultStore(Option<std::sync::Arc<keyring_core::CredentialStore>>);
        impl Drop for RestoreDefaultStore {
            fn drop(&mut self) {
                keyring_core::unset_default_store();
                if let Some(previous) = self.0.take() {
                    keyring_core::set_default_store(previous);
                }
            }
        }

        let store = mock::Store::new().unwrap();
        let _restore = RestoreDefaultStore(keyring_core::get_default_store());
        keyring_core::set_default_store(store);
        let credential = keychain_entry(PAIRING_TOKEN_KEYCHAIN_ID).unwrap();
        let mock = credential.as_any().downcast_ref::<mock::Cred>().unwrap();
        let deny_next_read = || {
            mock.set_error(Error::NoStorageAccess(Box::new(std::io::Error::from(
                std::io::ErrorKind::PermissionDenied,
            ))));
        };
        credential.set_password("existing-test-token").unwrap();

        let temp = TempDir::new().unwrap();
        let db = init_at_path(temp.path()).unwrap();
        let connection = db.lock().unwrap();
        save_settings(
            &connection,
            &json!({ "state": { "extensionPairingToken": "legacy-test-token" } }).to_string(),
        )
        .unwrap();

        deny_next_read();
        assert!(migrate_legacy_pairing_token(&connection).is_err());
        assert_eq!(credential.get_password().unwrap(), "existing-test-token");
        assert_eq!(
            read_pairing_token_from_settings(&connection)
                .unwrap()
                .as_deref(),
            Some("legacy-test-token")
        );

        deny_next_read();
        assert!(get_or_create_keychain_pairing_token().is_err());
        assert_eq!(credential.get_password().unwrap(), "existing-test-token");

        migrate_legacy_pairing_token(&connection).unwrap();
        assert!(read_pairing_token_from_settings(&connection)
            .unwrap()
            .is_none());
        assert_eq!(
            get_or_create_keychain_pairing_token().unwrap(),
            "existing-test-token"
        );

        credential.set_password(" ").unwrap();
        save_settings(
            &connection,
            &json!({ "state": { "extensionPairingToken": "legacy-test-token" } }).to_string(),
        )
        .unwrap();
        connection
            .execute_batch(
                "CREATE TEMP TRIGGER reject_token_cleanup BEFORE UPDATE ON settings
                 BEGIN SELECT RAISE(ABORT, 'simulated settings write failure'); END;",
            )
            .unwrap();
        assert!(migrate_legacy_pairing_token(&connection).is_err());
        assert_eq!(credential.get_password().unwrap(), " ");
        assert_eq!(
            read_pairing_token_from_settings(&connection)
                .unwrap()
                .as_deref(),
            Some("legacy-test-token")
        );
        connection
            .execute_batch("DROP TRIGGER reject_token_cleanup;")
            .unwrap();
        migrate_legacy_pairing_token(&connection).unwrap();
        assert_eq!(credential.get_password().unwrap(), "legacy-test-token");

        credential.delete_credential().unwrap();
        std::thread::scope(|scope| {
            let other = scope.spawn(get_or_create_keychain_pairing_token);
            let first = get_or_create_keychain_pairing_token().unwrap();
            assert_eq!(other.join().unwrap().unwrap(), first);
            assert_eq!(credential.get_password().unwrap(), first);
        });
    }

    #[test]
    fn keyring_core_isolated_mock_search_ignores_unpopulated_entries_and_formats_debug() {
        use keyring_core::{mock, CredentialStore, Entry};

        let store: std::sync::Arc<CredentialStore> = mock::Store::new().unwrap();
        let unpopulated = Entry::new_in_store(&store, KEYCHAIN_SERVICE, "empty-entry").unwrap();
        let populated = Entry::new_in_store(&store, KEYCHAIN_SERVICE, "stored-entry").unwrap();
        populated.set_password("secret-value").unwrap();

        let matches = Entry::search_in_store(
            &store,
            &std::collections::HashMap::from([("service", KEYCHAIN_SERVICE)]),
        )
        .unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].get_password().unwrap(), "secret-value");
        assert!(!format!("{unpopulated:?}").is_empty());
        assert!(!format!("{store:?}").is_empty());
    }

    #[test]
    fn portable_persistence_redacts_unparseable_download_urls() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let data = json!([{
            "id": "download-1",
            "status": "queued",
            "url": "not a URL secret=secret"
        }])
        .to_string();

        replace_downloads(&mut connection, &data, true).unwrap();

        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert_eq!(saved["url"], "");
        assert_eq!(saved["status"], "failed");
        assert!(!saved.to_string().contains("secret"));
    }

    #[test]
    fn portable_initialization_sanitizes_existing_downloads() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let data = json!([{
            "id": "download-1",
            "status": "queued",
            "url": "https://example.com/file",
            "password": "secret",
            "lastError": "request failed with token=PORTABLE_EXISTING_QUERY_TOKEN"
        }])
        .to_string();
        replace_downloads(&mut connection, &data, false).unwrap();
        drop(connection);
        drop(state);

        let state = init_at_path_internal(temp.path(), true).unwrap();
        let connection = state.lock().unwrap();
        let saved: Value = serde_json::from_str(&load_downloads(&connection).unwrap()[0]).unwrap();
        assert!(saved.get("password").is_none());
        assert!(!saved.to_string().contains("PORTABLE_EXISTING_QUERY_TOKEN"));
    }

    #[test]
    fn rejects_malformed_settings_state_without_panicking() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let connection = state.lock().unwrap();
        save_settings(
            &connection,
            &json!({ "state": "corrupted", "version": 3 }).to_string(),
        )
        .unwrap();

        let result = save_pairing_token_to_settings(&connection, "token", true);

        assert_eq!(
            result.unwrap_err(),
            "persisted settings state must be an object"
        );
    }

    #[test]
    fn pairing_token_is_persisted_before_frontend_settings_exist() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let connection = state.lock().unwrap();

        save_pairing_token_to_settings(&connection, "initial-token", true).unwrap();

        assert_eq!(
            load_pairing_token_from_settings(&connection).unwrap().as_deref(),
            Some("initial-token")
        );
    }

    #[test]
    fn migration_notice_is_persistent_until_acknowledged() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let connection = state.lock().unwrap();

        record_notice(&connection, TOKEN_CHANGED_NOTICE).unwrap();
        assert!(has_pending_notice(&connection, TOKEN_CHANGED_NOTICE).unwrap());
        assert!(has_pending_notice(&connection, TOKEN_CHANGED_NOTICE).unwrap());

        acknowledge_pairing_token_notice(&connection).unwrap();
        assert!(!has_pending_notice(&connection, TOKEN_CHANGED_NOTICE).unwrap());
    }

    #[test]
    fn rejects_two_download_ids_from_claiming_the_same_primary_path() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();

        set_ownership_paths(
            &mut connection,
            "first",
            "/downloads/file.bin",
            &["/downloads/file.bin".to_string()],
        )
        .unwrap();
        let error = set_ownership_paths(
            &mut connection,
            "second",
            "/downloads/file.bin",
            &["/downloads/file.bin".to_string()],
        )
            .expect_err("a primary path must have one live owner");

        assert!(error.contains("already owned"));
        assert_eq!(
            load_ownership(&connection).unwrap(),
            vec![(
                "first".to_string(),
                "/downloads/file.bin".to_string(),
                vec!["/downloads/file.bin".to_string()]
            )]
        );
        set_ownership_paths(
            &mut connection,
            "first",
            "/downloads/renamed.bin",
            &["/downloads/renamed.bin".to_string()],
        )
        .unwrap();
    }

    #[test]
    fn rejects_overlap_with_any_owned_torrent_path() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();

        set_ownership_paths(
            &mut connection,
            "first",
            "/downloads/root",
            &[
                "/downloads/root/a.bin".to_string(),
                "/downloads/root/b.bin".to_string(),
            ],
        )
        .unwrap();
        let error = set_ownership_paths(
            &mut connection,
            "second",
            "/downloads/root",
            &["/downloads/root/c.bin".to_string()],
        )
        .expect_err("a torrent root must not be reused");
        assert!(error.contains("already owned"));
    }

    #[test]
    fn removal_reservations_block_later_download_ownership_claims() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();

        set_ownership_and_removal_paths(
            &mut connection,
            "torrent",
            "/downloads/selected.bin",
            &["/downloads/selected.bin".to_string()],
            &["/downloads/unselected.bin".to_string()],
        )
        .unwrap();
        let error = set_ownership_paths(
            &mut connection,
            "later",
            "/downloads/unselected.bin",
            &["/downloads/unselected.bin".to_string()],
        )
        .expect_err("a planned Torrent deletion must reserve its path");

        assert!(error.contains("already owned"));
        remove_torrent_removal_paths(&connection, "torrent").unwrap();
        set_ownership_paths(
            &mut connection,
            "later",
            "/downloads/unselected.bin",
            &["/downloads/unselected.bin".to_string()],
        )
        .unwrap();
    }

    #[test]
    fn malformed_owned_path_json_fails_closed_for_loading_and_new_claims() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        connection
            .execute(
                "INSERT INTO download_ownership (id, primary_path) VALUES (?1, ?2)",
                params!["broken-owned", "/downloads/broken.bin"],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO download_owned_paths (id, paths) VALUES (?1, ?2)",
                params!["broken-owned", "{not-json"],
            )
            .unwrap();

        let error =
            load_ownership(&connection).expect_err("malformed owned paths must not be ignored");
        assert!(error.contains("broken-owned"));

        let error = set_ownership_paths(
            &mut connection,
            "later",
            "/downloads/later.bin",
            &["/downloads/later.bin".to_string()],
        )
        .expect_err("new ownership claims must fail closed");
        assert!(error.contains("broken-owned"));
        assert_eq!(
            connection
                .query_row(
                    "SELECT COUNT(*) FROM download_ownership WHERE id = 'later'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            0
        );
    }

    #[test]
    fn malformed_removal_path_json_fails_closed_for_loading_and_new_claims() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        connection
            .execute(
                "INSERT INTO download_ownership (id, primary_path) VALUES (?1, ?2)",
                params!["broken-removal", "/downloads/broken.bin"],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO download_removal_paths (id, paths) VALUES (?1, ?2)",
                params!["broken-removal", "{not-json"],
            )
            .unwrap();

        let error = load_all_torrent_removal_paths(&connection)
            .expect_err("malformed removal paths must not be ignored");
        assert!(error.contains("broken-removal"));

        let error = set_ownership_paths(
            &mut connection,
            "later",
            "/downloads/later.bin",
            &["/downloads/later.bin".to_string()],
        )
        .expect_err("new ownership claims must fail closed");
        assert!(error.contains("broken-removal"));
        assert_eq!(
            connection
                .query_row(
                    "SELECT COUNT(*) FROM download_ownership WHERE id = 'later'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            0
        );
    }

    #[test]
    fn torrent_ownership_and_removal_reservation_commit_atomically() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        connection
            .execute_batch(
                "CREATE TRIGGER reject_torrent_removal
                 BEFORE INSERT ON download_removal_paths
                 BEGIN SELECT RAISE(ABORT, 'test rejection'); END;",
            )
            .unwrap();

        let error = set_ownership_and_removal_paths(
            &mut connection,
            "torrent",
            "/downloads/selected.bin",
            &["/downloads/selected.bin".to_string()],
            &["/downloads/unselected.bin".to_string()],
        )
        .expect_err("the injected reservation failure must abort the transaction");

        assert!(error.contains("test rejection"));
        assert!(load_ownership(&connection).unwrap().is_empty());
        assert!(load_torrent_removal_paths(&connection, "torrent")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn restart_reclaims_only_observed_terminal_torrent_reservations() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let completed_missing = temp.path().join("completed-missing.bin");
        let completed_present = temp.path().join("completed-present.bin");
        let failed_present = temp.path().join("failed-present.bin");
        let queued_missing = temp.path().join("queued-missing.bin");
        fs::write(&completed_present, b"old").unwrap();
        fs::write(&failed_present, b"old").unwrap();

        for (id, status, path) in [
            ("completed-missing", "completed", &completed_missing),
            ("completed-present", "completed", &completed_present),
            ("failed-present", "failed", &failed_present),
            ("queued-missing", "queued", &queued_missing),
        ] {
            let selected_path = temp.path().join(format!("{id}-selected.bin"));
            set_ownership_and_removal_paths(
                &mut connection,
                id,
                &selected_path.to_string_lossy(),
                &[selected_path.to_string_lossy().to_string()],
                &[path.to_string_lossy().to_string()],
            )
            .unwrap();
            let record = json!({
                "id": id,
                "status": status,
                "isTorrent": true,
                "torrentRemoveUnselectedFile": true
            })
            .to_string();
            connection
                .execute(
                    "INSERT INTO downloads (id, status, queue_id, data) VALUES (?1, ?2, ?3, ?4)",
                    params![id, status, "main", record],
                )
                .unwrap();
        }

        assert_eq!(
            reconcile_torrent_removal_paths_after_restart(&connection).unwrap(),
            1
        );
        assert!(load_torrent_removal_paths(&connection, "completed-missing")
            .unwrap()
            .is_empty());
        assert_eq!(
            load_torrent_removal_paths(&connection, "failed-present").unwrap(),
            vec![failed_present.to_string_lossy().to_string()]
        );
        assert_eq!(
            load_torrent_removal_paths(&connection, "completed-present")
                .unwrap(),
            vec![completed_present.to_string_lossy().to_string()]
        );
        assert_eq!(
            load_torrent_removal_paths(&connection, "queued-missing")
                .unwrap(),
            vec![queued_missing.to_string_lossy().to_string()]
        );

        set_ownership_paths(
            &mut connection,
            "replacement",
            &completed_missing.to_string_lossy(),
            &[completed_missing.to_string_lossy().to_string()],
        )
        .unwrap();

        let error = set_ownership_paths(
            &mut connection,
            "failed-replacement",
            &failed_present.to_string_lossy(),
            &[failed_present.to_string_lossy().to_string()],
        )
        .expect_err("an unobserved failed Torrent cleanup must keep its path reserved");
        assert!(error.contains("already owned"));
    }

    #[test]
    fn restart_keeps_orphaned_torrent_removal_reservations_conservative() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let mut connection = state.lock().unwrap();
        let reserved = temp.path().join("orphaned-unselected.bin");
        set_ownership_and_removal_paths(
            &mut connection,
            "orphaned",
            &temp.path().join("orphaned-selected.bin").to_string_lossy(),
            &[temp
                .path()
                .join("orphaned-selected.bin")
                .to_string_lossy()
                .to_string()],
            &[reserved.to_string_lossy().to_string()],
        )
        .unwrap();

        assert_eq!(
            reconcile_torrent_removal_paths_after_restart(&connection).unwrap(),
            0
        );
        assert_eq!(
            load_torrent_removal_paths(&connection, "orphaned").unwrap(),
            vec![reserved.to_string_lossy().to_string()]
        );
    }

    #[test]
    fn restart_keeps_malformed_torrent_removal_reservations_conservative() {
        let temp = TempDir::new().unwrap();
        let state = init_at_path(temp.path()).unwrap();
        let connection = state.lock().unwrap();
        for (id, encoded_paths) in [
            ("empty", "[]"),
            ("relative", r#"["relative-file.bin"]"#),
            ("empty-path", r#"[""]"#),
        ] {
            connection
                .execute(
                    "INSERT INTO download_removal_paths (id, paths) VALUES (?1, ?2)",
                    params![id, encoded_paths],
                )
                .unwrap();
            connection
                .execute(
                    "INSERT INTO downloads (id, status, queue_id, data) VALUES
                     (?1, 'completed', 'main', '{}')",
                    params![id],
                )
                .unwrap();
        }

        assert_eq!(
            reconcile_torrent_removal_paths_after_restart(&connection).unwrap(),
            0
        );
        assert_eq!(
            connection
                .query_row(
                    "SELECT COUNT(*) FROM download_removal_paths",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            3
        );
    }

    #[test]
    fn recover_downloads_from_migration_backup_restores_empty_downloads_and_excludes_tombstones() {
        let root = TempDir::new().unwrap();
        let db = init_at_path(root.path()).unwrap();
        let mut connection = db.lock().unwrap();

        let backup_path = root.path().join("firelink.sqlite.backup-schema-v3-20260907T120000Z-unit");
        {
            let backup_conn = Connection::open(&backup_path).unwrap();
            backup_conn.execute_batch("
                CREATE TABLE downloads (id TEXT PRIMARY KEY, status TEXT NOT NULL, queue_id TEXT, data TEXT NOT NULL);
                INSERT INTO downloads VALUES ('keep-1', 'completed', 'main', '{\"id\":\"keep-1\",\"fileName\":\"keep1.bin\",\"status\":\"completed\"}');
                INSERT INTO downloads VALUES ('keep-2', 'completed', 'main', '{\"id\":\"keep-2\",\"fileName\":\"keep2.bin\",\"status\":\"completed\"}');
                INSERT INTO downloads VALUES ('deleted-tombstone', 'completed', 'main', '{\"id\":\"deleted-tombstone\",\"fileName\":\"deleted.bin\",\"status\":\"completed\"}');
                CREATE TABLE download_ownership (id TEXT PRIMARY KEY, primary_path TEXT NOT NULL);
                INSERT INTO download_ownership VALUES ('keep-1', '/path/to/keep1.bin');
                INSERT INTO download_ownership VALUES ('deleted-tombstone', '/path/to/deleted.bin');
                CREATE TABLE queues (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                INSERT INTO queues VALUES ('custom-queue', '{\"id\":\"custom-queue\",\"name\":\"Custom\"}');
            ").unwrap();
        }

        // Simulate that a removal job already exists in download_removal_jobs
        connection.execute(
            "INSERT INTO download_removal_jobs (id, data) VALUES (?1, ?2)",
            params![
                "deleted-tombstone",
                r#"{"id":"deleted-tombstone","revision":1,"deleteAssets":true,"phase":"completed","error":null}"#
            ],
        ).unwrap();

        recover_downloads_from_migration_backup(&mut connection, root.path(), false).unwrap();

        let loaded = load_downloads(&connection).unwrap();
        assert_eq!(loaded.len(), 2);
        assert!(loaded.iter().any(|d| d.contains("keep-1")));
        assert!(loaded.iter().any(|d| d.contains("keep-2")));
        assert!(!loaded.iter().any(|d| d.contains("deleted-tombstone")));

        // Ownership should be restored for keep-1 but not for deleted-tombstone
        assert_eq!(
            connection.query_row::<String, _, _>(
                "SELECT primary_path FROM download_ownership WHERE id = 'keep-1'",
                [],
                |r| r.get(0)
            ).unwrap(),
            "/path/to/keep1.bin"
        );
        assert_eq!(
            connection.query_row::<i64, _, _>(
                "SELECT COUNT(*) FROM download_ownership WHERE id = 'deleted-tombstone'",
                [],
                |r| r.get(0)
            ).unwrap(),
            0
        );

        // Custom queue should be restored
        assert!(load_queues(&connection).unwrap().iter().any(|q| q.contains("custom-queue")));

        assert_eq!(
            connection.query_row::<String, _, _>(
                "SELECT value FROM metadata WHERE key = 'migration-backup-recovered:schema-v3'",
                [],
                |r| r.get(0)
            ).unwrap(),
            "complete"
        );
    }

    #[test]
    fn recover_downloads_from_migration_backup_skips_when_downloads_exist() {
        let root = TempDir::new().unwrap();
        let db = init_at_path(root.path()).unwrap();
        let mut connection = db.lock().unwrap();

        let backup_path = root.path().join("firelink.sqlite.backup-schema-v3-20260907T120000Z-unit");
        {
            let backup_conn = Connection::open(&backup_path).unwrap();
            backup_conn.execute_batch("
                CREATE TABLE downloads (id TEXT PRIMARY KEY, status TEXT NOT NULL, queue_id TEXT, data TEXT NOT NULL);
                INSERT INTO downloads VALUES ('from-backup', 'completed', 'main', '{\"id\":\"from-backup\"}');
            ").unwrap();
        }

        connection.execute(
            "INSERT INTO downloads (id, status, queue_id, data) VALUES ('existing', 'completed', 'main', '{\"id\":\"existing\"}')",
            []
        ).unwrap();
        connection.execute("DELETE FROM metadata WHERE key = 'migration-backup-recovered:schema-v3'", []).unwrap();

        recover_downloads_from_migration_backup(&mut connection, root.path(), false).unwrap();

        let loaded = load_downloads(&connection).unwrap();
        assert_eq!(loaded.len(), 1);
        assert!(loaded[0].contains("existing"));
        assert_eq!(
            connection.query_row::<String, _, _>(
                "SELECT value FROM metadata WHERE key = 'migration-backup-recovered:schema-v3'",
                [],
                |r| r.get(0)
            ).unwrap(),
            "skipped"
        );
    }

    #[test]
    fn recover_downloads_from_migration_backup_repairs_orphaned_owned_rows() {
        let root = TempDir::new().unwrap();
        let db = init_at_path(root.path()).unwrap();
        let mut connection = db.lock().unwrap();

        let backup_path = root
            .path()
            .join("firelink.sqlite.backup-schema-v3-20260907T120000Z-partial");
        {
            let backup_conn = Connection::open(&backup_path).unwrap();
            backup_conn
                .execute_batch(
                    r#"
                    CREATE TABLE downloads (id TEXT PRIMARY KEY, status TEXT NOT NULL, queue_id TEXT, data TEXT NOT NULL);
                    INSERT INTO downloads VALUES ('orphaned', 'completed', 'custom-queue', '{"id":"orphaned","fileName":"orphaned.bin","status":"completed","queueId":"custom-queue"}');
                    INSERT INTO downloads VALUES ('not-owned', 'completed', 'custom-queue', '{"id":"not-owned","fileName":"not-owned.bin","status":"completed","queueId":"custom-queue"}');
                    CREATE TABLE download_ownership (id TEXT PRIMARY KEY, primary_path TEXT NOT NULL);
                    INSERT INTO download_ownership VALUES ('orphaned', '/downloads/orphaned.bin');
                    INSERT INTO download_ownership VALUES ('not-owned', '/downloads/not-owned.bin');
                    CREATE TABLE download_owned_paths (id TEXT PRIMARY KEY, paths TEXT NOT NULL);
                    INSERT INTO download_owned_paths VALUES ('orphaned', '["/downloads/orphaned.bin"]');
                    CREATE TABLE queues (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                    INSERT INTO queues VALUES ('custom-queue', '{"id":"custom-queue","name":"Custom"}');
                    "#,
                )
                .unwrap();
        }

        // Simulate a live row surviving a partial renderer snapshot while its
        // previously persisted ownership record has no corresponding row.
        connection
            .execute(
                "INSERT INTO downloads (id, status, queue_id, data) VALUES ('new-download', 'failed', 'main', '{\"id\":\"new-download\",\"status\":\"failed\"}')",
                [],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO download_ownership (id, primary_path) VALUES ('orphaned', '/downloads/orphaned.bin')",
                [],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO download_owned_paths (id, paths) VALUES ('orphaned', '[\"/downloads/orphaned.bin\"]')",
                [],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO metadata (key, value) VALUES ('migration-backup-recovered:schema-v3', 'skipped')",
                [],
            )
            .unwrap();

        recover_downloads_from_migration_backup(&mut connection, root.path(), false).unwrap();

        let loaded = load_downloads(&connection).unwrap();
        assert_eq!(loaded.len(), 2);
        assert!(loaded.iter().any(|data| data.contains("new-download")));
        assert!(loaded.iter().any(|data| data.contains("orphaned")));
        assert!(!loaded.iter().any(|data| data.contains("not-owned")));
        assert!(load_queues(&connection)
            .unwrap()
            .iter()
            .any(|data| data.contains("custom-queue")));
        assert_eq!(
            connection
                .query_row::<String, _, _>(
                    "SELECT value FROM metadata WHERE key = 'migration-backup-recovered:schema-v3'",
                    [],
                    |row| row.get(0),
                )
                .unwrap(),
            "complete"
        );

        // A later startup must not duplicate a repaired row.
        recover_downloads_from_migration_backup(&mut connection, root.path(), false).unwrap();
        assert_eq!(load_downloads(&connection).unwrap().len(), 2);

        // The repair remains available even after the marker becomes
        // complete, because a later stale snapshot can create the same
        // orphan shape again.
        connection
            .execute("DELETE FROM downloads WHERE id = 'orphaned'", [])
            .unwrap();
        recover_downloads_from_migration_backup(&mut connection, root.path(), false).unwrap();
        assert_eq!(load_downloads(&connection).unwrap().len(), 2);
    }

    #[test]
    fn recover_downloads_from_migration_backup_narrows_empty_table_to_owned_rows() {
        let root = TempDir::new().unwrap();
        let db = init_at_path(root.path()).unwrap();
        let mut connection = db.lock().unwrap();

        let backup_path = root
            .path()
            .join("firelink.sqlite.backup-schema-v3-20260907T120000Z-empty");
        {
            let backup_conn = Connection::open(&backup_path).unwrap();
            backup_conn
                .execute_batch(
                    r#"
                    CREATE TABLE downloads (id TEXT PRIMARY KEY, status TEXT NOT NULL, queue_id TEXT, data TEXT NOT NULL);
                    INSERT INTO downloads VALUES ('owned', 'completed', 'main', '{"id":"owned","fileName":"owned.bin","status":"completed"}');
                    INSERT INTO downloads VALUES ('not-owned', 'completed', 'main', '{"id":"not-owned","fileName":"not-owned.bin","status":"completed"}');
                    CREATE TABLE download_ownership (id TEXT PRIMARY KEY, primary_path TEXT NOT NULL);
                    INSERT INTO download_ownership VALUES ('owned', '/downloads/owned.bin');
                    INSERT INTO download_ownership VALUES ('not-owned', '/downloads/not-owned.bin');
                    "#,
                )
                .unwrap();
        }

        // An empty downloads table is ambiguous once durable native ownership
        // exists. Restore only the ownership-backed IDs; never repopulate the
        // UI from unrelated backup rows.
        connection
            .execute(
                "INSERT INTO download_ownership (id, primary_path) VALUES ('owned', '/downloads/owned.bin')",
                [],
            )
            .unwrap();

        recover_downloads_from_migration_backup(&mut connection, root.path(), false).unwrap();

        let loaded = load_downloads(&connection).unwrap();
        assert_eq!(loaded.len(), 1);
        assert!(loaded[0].contains("owned"));
        assert!(!loaded[0].contains("not-owned"));
        assert_eq!(
            connection
                .query_row::<String, _, _>(
                    "SELECT value FROM metadata WHERE key = 'migration-backup-recovered:schema-v3'",
                    [],
                    |row| row.get(0),
                )
                .unwrap(),
            "complete"
        );
    }

    #[test]
    fn recover_downloads_from_migration_backup_restores_nonterminal_removal_jobs() {
        let root = TempDir::new().unwrap();
        let db = init_at_path(root.path()).unwrap();
        let mut connection = db.lock().unwrap();

        let backup_path = root
            .path()
            .join("firelink.sqlite.backup-schema-v3-20260907T120000Z-removals");
        {
            let backup_conn = Connection::open(&backup_path).unwrap();
            backup_conn
                .execute_batch(
                    r#"
                    CREATE TABLE downloads (id TEXT PRIMARY KEY, status TEXT NOT NULL, queue_id TEXT, data TEXT NOT NULL);
                    INSERT INTO downloads VALUES ('pending-removal', 'paused', 'main', '{"id":"pending-removal","status":"paused"}');
                    INSERT INTO downloads VALUES ('failed-removal', 'failed', 'main', '{"id":"failed-removal","status":"failed"}');
                    INSERT INTO downloads VALUES ('completed-removal', 'completed', 'main', '{"id":"completed-removal","status":"completed"}');
                    "#,
                )
                .unwrap();
        }

        for (id, phase) in [
            ("pending-removal", "pending"),
            ("failed-removal", "failed"),
            ("completed-removal", "completed"),
        ] {
            connection
                .execute(
                    "INSERT INTO download_removal_jobs (id, data) VALUES (?1, ?2)",
                    rusqlite::params![
                        id,
                        format!(
                            "{{\"id\":\"{id}\",\"revision\":1,\"deleteAssets\":true,\"phase\":\"{phase}\",\"error\":null}}"
                        )
                    ],
                )
                .unwrap();
        }

        recover_downloads_from_migration_backup(&mut connection, root.path(), false).unwrap();

        let loaded = load_downloads(&connection).unwrap();
        assert_eq!(loaded.len(), 2);
        assert!(loaded.iter().any(|data| data.contains("pending-removal")));
        assert!(loaded.iter().any(|data| data.contains("failed-removal")));
        assert!(!loaded.iter().any(|data| data.contains("completed-removal")));
    }

    #[test]
    fn recover_downloads_from_migration_backup_does_not_mark_unresolved_orphans_complete() {
        let root = TempDir::new().unwrap();
        let db = init_at_path(root.path()).unwrap();
        let mut connection = db.lock().unwrap();

        let backup_path = root
            .path()
            .join("firelink.sqlite.backup-schema-v3-20260907T120000Z-unrelated");
        {
            let backup_conn = Connection::open(&backup_path).unwrap();
            backup_conn
                .execute_batch(
                    r#"
                    CREATE TABLE downloads (id TEXT PRIMARY KEY, status TEXT NOT NULL, queue_id TEXT, data TEXT NOT NULL);
                    INSERT INTO downloads VALUES ('unrelated', 'completed', 'main', '{"id":"unrelated","status":"completed"}');
                    "#,
                )
                .unwrap();
        }

        connection
            .execute(
                "INSERT INTO downloads (id, status, queue_id, data) VALUES ('live', 'completed', 'main', '{\"id\":\"live\",\"status\":\"completed\"}')",
                [],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO download_ownership (id, primary_path) VALUES ('missing-from-backup', '/downloads/missing.bin')",
                [],
            )
            .unwrap();

        recover_downloads_from_migration_backup(&mut connection, root.path(), false).unwrap();

        assert_eq!(load_downloads(&connection).unwrap().len(), 1);
        let recovery_marker: Option<String> = connection
            .query_row(
                "SELECT value FROM metadata WHERE key = 'migration-backup-recovered:schema-v3'",
                [],
                |row| row.get(0),
            )
            .optional()
            .unwrap();
        assert!(recovery_marker.is_none());
    }

    #[test]
    fn recover_downloads_from_migration_backup_repairs_malformed_rows_by_id() {
        let root = TempDir::new().unwrap();
        let db = init_at_path(root.path()).unwrap();
        let mut connection = db.lock().unwrap();

        let backup_path = root
            .path()
            .join("firelink.sqlite.backup-schema-v3-20260907T120000Z-malformed-row");
        {
            let backup_conn = Connection::open(&backup_path).unwrap();
            backup_conn
                .execute_batch(
                    r#"
                    CREATE TABLE downloads (id TEXT PRIMARY KEY, status TEXT NOT NULL, queue_id TEXT, data TEXT NOT NULL);
                    INSERT INTO downloads VALUES ('corrupt', 'completed', 'main', '{"id":"corrupt","status":"completed"}');
                    INSERT INTO downloads VALUES ('unrelated', 'completed', 'main', '{"id":"unrelated","status":"completed"}');
                    "#,
                )
                .unwrap();
        }

        connection
            .execute(
                "INSERT INTO downloads (id, status, queue_id, data) VALUES ('corrupt', 'completed', 'main', 'not-json')",
                [],
            )
            .unwrap();

        recover_downloads_from_migration_backup(&mut connection, root.path(), false).unwrap();

        let loaded = load_downloads(&connection).unwrap();
        assert_eq!(loaded.len(), 1);
        assert!(loaded[0].contains("corrupt"));
        assert!(!loaded[0].contains("unrelated"));
    }

    #[test]
    fn recover_downloads_from_migration_backup_skips_corrupt_candidate_and_continues_to_valid() {
        let root = TempDir::new().unwrap();
        let corrupt_path = root.path().join("firelink.sqlite.backup-schema-v3-20260907T130000Z-corrupt");
        fs::write(&corrupt_path, b"not a valid sqlite file").unwrap();

        let unrelated_path = root
            .path()
            .join("firelink.sqlite.backup-schema-v30-20260907T140000Z-unrelated");
        {
            let unrelated_conn = Connection::open(&unrelated_path).unwrap();
            unrelated_conn
                .execute_batch(
                    "CREATE TABLE downloads (id TEXT PRIMARY KEY, status TEXT NOT NULL, queue_id TEXT, data TEXT NOT NULL);\n                     INSERT INTO downloads VALUES ('unrelated', 'completed', 'main', '{\"id\":\"unrelated\"}');",
                )
                .unwrap();
        }

        let malformed_path = root
            .path()
            .join("firelink.sqlite.backup-schema-v3-20260907T120000Z-malformed");
        {
            let malformed_conn = Connection::open(&malformed_path).unwrap();
            malformed_conn
                .execute_batch(
                    "CREATE TABLE downloads (id TEXT PRIMARY KEY, status TEXT NOT NULL, queue_id TEXT, data TEXT NOT NULL);\n                     INSERT INTO downloads VALUES ('malformed', 'completed', 'main', 'not-json');",
                )
                .unwrap();
        }

        let valid_path = root.path().join("firelink.sqlite.backup-schema-v3-20260907T110000Z-valid");
        {
            let valid_conn = Connection::open(&valid_path).unwrap();
            valid_conn.execute_batch("
                CREATE TABLE downloads (id TEXT PRIMARY KEY, status TEXT NOT NULL, queue_id TEXT, data TEXT NOT NULL);
                INSERT INTO downloads VALUES ('valid-1', 'completed', 'main', '{\"id\":\"valid-1\"}');
            ").unwrap();
        }

        let db = init_at_path(root.path()).unwrap();
        let mut connection = db.lock().unwrap();

        connection.execute("DELETE FROM downloads", []).unwrap();
        connection.execute("DELETE FROM metadata WHERE key = 'migration-backup-recovered:schema-v3'", []).unwrap();

        recover_downloads_from_migration_backup(&mut connection, root.path(), false).unwrap();

        let loaded = load_downloads(&connection).unwrap();
        assert_eq!(loaded.len(), 1);
        assert!(loaded[0].contains("valid-1"));
        assert_eq!(
            connection.query_row::<String, _, _>(
                "SELECT value FROM metadata WHERE key = 'migration-backup-recovered:schema-v3'",
                [],
                |r| r.get(0)
            ).unwrap(),
            "complete"
        );
    }

    #[test]
    fn open_existing_database_rejects_missing_file_without_creating_it() {
        let root = TempDir::new().unwrap();
        let missing = root.path().join("missing.sqlite");
        assert!(open_existing_database(&missing).is_err());
        assert!(!missing.exists());
    }

    #[cfg(unix)]
    #[test]
    fn open_helpers_reject_symlinks() {
        use std::os::unix::fs::symlink;

        let root = TempDir::new().unwrap();
        let target = root.path().join("target.sqlite");
        {
            let conn = open_primary_database(&target).unwrap();
            conn.execute_batch("CREATE TABLE probe (id INTEGER PRIMARY KEY);")
                .unwrap();
        }
        let link = root.path().join("link.sqlite");
        symlink(&target, &link).unwrap();

        assert!(open_primary_database(&link).is_err());
        assert!(open_existing_database(&link).is_err());

        let linked_dir = root.path().join("linked-dir");
        let real_dir = root.path().join("real-dir");
        fs::create_dir(&real_dir).unwrap();
        symlink(&real_dir, &linked_dir).unwrap();
        let nested_db = linked_dir.join("nested.sqlite");
        let nested_conn = open_primary_database(&nested_db).unwrap();
        nested_conn
            .execute_batch("CREATE TABLE probe (id INTEGER PRIMARY KEY);")
            .unwrap();
    }

    #[test]
    fn open_primary_database_handles_hash_and_question_in_filename() {
        let root = TempDir::new().unwrap();
        let path = root.path().join("firelink#profile?v1.sqlite");
        let conn = open_primary_database(&path).unwrap();
        conn.execute_batch("CREATE TABLE probe (id INTEGER PRIMARY KEY);")
            .unwrap();
        assert!(path.is_file());
    }

    #[test]
    fn rusqlite_rejects_empty_and_comment_only_prepared_sql() {
        let conn = Connection::open_in_memory().unwrap();
        assert!(matches!(conn.prepare(""), Err(rusqlite::Error::Empty)));
        assert!(matches!(
            conn.prepare("-- comment only"),
            Err(rusqlite::Error::Empty)
        ));
    }

    #[test]
    fn configures_wal_mode_and_download_indexes_across_fresh_and_v5_migration() {
        let index_exists = |connection: &Connection, name: &str| -> bool {
            connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?1)",
                    params![name],
                    |row| row.get::<_, bool>(0),
                )
                .unwrap()
        };

        let fresh_dir = TempDir::new().unwrap();
        let fresh_state = init_at_path(fresh_dir.path()).unwrap();
        {
            let conn = fresh_state.lock().unwrap();
            let journal_mode: String = conn
                .pragma_query_value(None, "journal_mode", |row| row.get(0))
                .unwrap();
            assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
            assert!(index_exists(&conn, "idx_downloads_status"));
            assert!(index_exists(&conn, "idx_downloads_queue_id"));
        }

        let v5_dir = TempDir::new().unwrap();
        let v5_path = v5_dir.path().join(DATABASE_NAME);
        {
            let conn = Connection::open(&v5_path).unwrap();
            conn.execute_batch(
                "
                CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
                CREATE TABLE queues (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE downloads (
                    id TEXT PRIMARY KEY,
                    status TEXT NOT NULL,
                    queue_id TEXT,
                    data TEXT NOT NULL
                );
                CREATE TABLE download_ownership (id TEXT PRIMARY KEY, primary_path TEXT NOT NULL);
                CREATE TABLE download_owned_paths (id TEXT PRIMARY KEY, paths TEXT NOT NULL);
                CREATE TABLE download_removal_paths (id TEXT PRIMARY KEY, paths TEXT NOT NULL);
                CREATE TABLE download_removal_jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE download_removal_assets (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE migration_events (key TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
                CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE shutdown_terminal_journal (id TEXT PRIMARY KEY, lifecycle_generation TEXT NOT NULL);
                PRAGMA user_version = 5;
                ",
            )
            .unwrap();
        }
        let migrated_state = init_at_path(v5_dir.path()).unwrap();
        let conn = migrated_state.lock().unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, CURRENT_SCHEMA_VERSION);
        assert!(index_exists(&conn, "idx_downloads_status"));
        assert!(index_exists(&conn, "idx_downloads_queue_id"));
    }

    #[test]
    fn sanitize_persisted_downloads_syncs_indexed_status_and_remove_ownership_is_atomic() {
        let dir = TempDir::new().unwrap();
        let state = init_at_path(dir.path()).unwrap();
        {
            let mut conn = state.lock().unwrap();
            let payload = serde_json::json!({
                "id": "portable-secret-1",
                "url": "https://example.com/file.bin?token=secret",
                "filename": "file.bin",
                "status": "downloading",
                "queueId": "default"
            });
            conn.execute(
                "INSERT INTO downloads (id, status, queue_id, data) VALUES (?1, ?2, ?3, ?4)",
                params![
                    "portable-secret-1",
                    "downloading",
                    "default",
                    payload.to_string()
                ],
            )
            .unwrap();

            sanitize_persisted_downloads(&mut conn).unwrap();

            let (indexed_status, data_raw): (String, String) = conn
                .query_row(
                    "SELECT status, data FROM downloads WHERE id = ?1",
                    params!["portable-secret-1"],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            let decoded: Value = serde_json::from_str(&data_raw).unwrap();
            assert_eq!(
                decoded.get("status").and_then(Value::as_str),
                Some("failed")
            );
            assert_eq!(
                indexed_status, "failed",
                "indexed downloads.status must stay synchronized with sanitized data.status"
            );

            set_ownership_and_removal_paths(
                &mut conn,
                "own-1",
                "/tmp/own-1/main.bin",
                &["/tmp/own-1/main.bin".to_string()],
                &["/tmp/own-1/extra.bin".to_string()],
            )
            .unwrap();
            remove_ownership(&conn, "own-1").unwrap();
            let remaining: i64 = conn
                .query_row(
                    "SELECT (SELECT COUNT(*) FROM download_ownership WHERE id = 'own-1') + \
                     (SELECT COUNT(*) FROM download_owned_paths WHERE id = 'own-1') + \
                     (SELECT COUNT(*) FROM download_removal_paths WHERE id = 'own-1')",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(remaining, 0);
        }
    }

    #[test]
    fn replace_downloads_tx_differential_fast_path_preserves_order_and_handles_reorders() {
        let dir = TempDir::new().unwrap();
        let state = init_at_path(dir.path()).unwrap();
        let mut conn = state.lock().unwrap();

        let make_row = |i: usize, status: &str| {
            serde_json::json!({
                "id": format!("bench-{i:04}"),
                "url": format!("https://example.com/file_{i}.bin"),
                "fileName": format!("file_{i}.bin"),
                "status": status,
                "queueId": "default"
            })
            .to_string()
        };

        let mut rows: Vec<String> = (0..1000).map(|i| make_row(i, "completed")).collect();
        {
            let tx = conn.transaction().unwrap();
            replace_downloads_tx(&tx, &rows).unwrap();
            tx.commit().unwrap();
        }

        // Mutate 1 row out of 1000 and append 1 new row (hits differential fast path).
        rows[500] = make_row(500, "downloading");
        rows.push(make_row(1000, "queued"));
        let start = std::time::Instant::now();
        {
            let tx = conn.transaction().unwrap();
            replace_downloads_tx(&tx, &rows).unwrap();
            tx.commit().unwrap();
        }
        let elapsed = start.elapsed();
        eprintln!(
            "BENCH replace_downloads_tx (1000 rows, 1 update + 1 append): {:?}",
            elapsed
        );

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM downloads", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1001);
        let status_500: String = conn
            .query_row(
                "SELECT status FROM downloads WHERE id = 'bench-0500'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(status_500, "downloading");

        // Reorder (swap 0 and 1) and remove last row (hits full-replace fallback).
        rows.swap(0, 1);
        rows.pop();
        {
            let tx = conn.transaction().unwrap();
            replace_downloads_tx(&tx, &rows).unwrap();
            tx.commit().unwrap();
        }
        let ordered_first: String = conn
            .query_row(
                "SELECT id FROM downloads ORDER BY rowid LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ordered_first, "bench-0001");
    }

    #[test]
    fn pre_update_backup_creates_valid_snapshot_prunes_old_copies_and_skips_portable() {
        let temp_dir = tempfile::tempdir().expect("tempdir");
        let standard_dir = temp_dir.path().join("standard");
        let db_state = init_at_path_internal(&standard_dir, false).expect("init standard db");

        {
            let conn = db_state.lock().expect("lock");
            conn.execute(
                "INSERT INTO settings (id, data) VALUES (1, '{\"theme\":\"dark\"}')",
                [],
            )
            .expect("insert settings");
        }

        let first = db_state
            .create_pre_update_backup("1.5.3")
            .expect("first backup")
            .expect("standard backup path");
        assert!(first.is_file());
        std::thread::sleep(std::time::Duration::from_millis(20));
        let second = db_state
            .create_pre_update_backup("1.5.4")
            .expect("second backup")
            .expect("standard backup path");
        std::thread::sleep(std::time::Duration::from_millis(20));
        let third = db_state
            .create_pre_update_backup("1.5.5")
            .expect("third backup")
            .expect("standard backup path");
        assert!(third.is_file());

        let canonical_dir = fs::canonicalize(&standard_dir).expect("canonicalize");
        let prefix = format!("{DATABASE_NAME}.backup-pre-update-");
        let remaining_backups: Vec<PathBuf> = fs::read_dir(&canonical_dir)
            .expect("read_dir")
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with(&prefix))
            })
            .collect();
        assert_eq!(remaining_backups.len(), 2);
        assert!(remaining_backups.contains(&second));
        assert!(remaining_backups.contains(&third));

        let snapshot_conn = open_existing_database(&third).expect("open snapshot");
        let data: String = snapshot_conn
            .query_row("SELECT data FROM settings WHERE id = 1", [], |row| row.get(0))
            .expect("query snapshot settings");
        assert_eq!(data, "{\"theme\":\"dark\"}");

        let portable_dir = temp_dir.path().join("portable");
        let portable_state = init_at_path_internal(&portable_dir, true).expect("init portable db");
        assert_eq!(
            portable_state
                .create_pre_update_backup("1.5.3")
                .expect("portable call"),
            None
        );
    }

    #[test]
    fn is_keychain_access_granted_reads_persisted_consent_flag() {
        let dir = TempDir::new().expect("tempdir");
        let db = init_at_path(dir.path()).expect("init db");
        let connection = db.lock().expect("lock db");

        assert!(!is_keychain_access_granted(&connection).expect("empty settings"));

        save_settings(
            &connection,
            r#"{"state":{"keychainAccessGranted":false},"version":3}"#,
        )
        .expect("save false");
        assert!(!is_keychain_access_granted(&connection).expect("false flag"));

        save_settings(
            &connection,
            r#"{"state":{"keychainAccessGranted":true},"version":3}"#,
        )
        .expect("save true");
        assert!(is_keychain_access_granted(&connection).expect("true flag"));

        save_settings(&connection, r#"{"keychainAccessGranted":true}"#).expect("save flat true");
        assert!(is_keychain_access_granted(&connection).expect("flat true flag"));
    }
}
