use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::Manager;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadOwnershipRecord {
    id: String,
    primary_path: String,
    owned_paths: Vec<String>,
}

pub fn canonical_download_filename(filename: &str) -> String {
    const MAX_FILENAME_BYTES: usize = 255;
    const TRUNCATION_MARKER: &str = "…";

    let leaf = filename.replace('\\', "/");
    let leaf = Path::new(&leaf)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("download");
    let sanitized = leaf
        .chars()
        .map(|character| {
            if character.is_control()
                || matches!(
                    character,
                    '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
                )
            {
                '-'
            } else {
                character
            }
        })
        .collect::<String>();
    let sanitized = sanitized.trim().trim_end_matches(['.', ' ']);
    let canonical = if sanitized.is_empty() || matches!(sanitized, "." | "..") {
        "download".to_string()
    } else if crate::platform::is_windows_reserved_filename(sanitized) {
        let path = Path::new(sanitized);
        let stem = path
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("download");
        match path.extension().and_then(|value| value.to_str()) {
            Some(extension) => format!("{stem}-.{extension}"),
            None => format!("{stem}-"),
        }
    } else {
        sanitized.to_string()
    };

    if canonical.len() <= MAX_FILENAME_BYTES {
        return canonical;
    }

    let extension = Path::new(&canonical)
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| format!(".{value}"))
        .unwrap_or_default();
    let base = canonical
        .strip_suffix(&extension)
        .unwrap_or(canonical.as_str());
    let base_budget = MAX_FILENAME_BYTES
        .saturating_sub(extension.len())
        .saturating_sub(TRUNCATION_MARKER.len());

    if base_budget == 0 {
        return truncate_utf8_to_bytes(&canonical, MAX_FILENAME_BYTES);
    }

    format!(
        "{}{}{}",
        truncate_utf8_to_bytes(base, base_budget),
        TRUNCATION_MARKER,
        extension
    )
}

fn truncate_utf8_to_bytes(value: &str, max_bytes: usize) -> String {
    let mut end = 0;
    for (index, character) in value.char_indices() {
        let next = index + character.len_utf8();
        if next > max_bytes {
            break;
        }
        end = next;
    }
    value[..end].to_string()
}

pub fn expected_primary_path<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    destination: &str,
    filename: &str,
) -> Result<PathBuf, String> {
    let resolved_dest = crate::resolve_path(destination, app_handle);
    if !crate::is_safe_path(&resolved_dest, app_handle) {
        return Err("Path traversal blocked".to_string());
    }

    let safe_filename = canonical_download_filename(filename);
    let path = resolved_dest.join(safe_filename);
    if crate::path_has_symlink_component(&path) {
        return Err("Download path may not contain symlink components".to_string());
    }
    crate::canonicalize_with_missing_components(&path)
        .ok_or_else(|| "Download path could not be canonicalized".to_string())
}

pub fn set_primary_path<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    id: &str,
    path: &Path,
) -> Result<(), String> {
    set_owned_paths(app_handle, id, &[path.to_path_buf()])
}

pub fn set_owned_paths<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    id: &str,
    paths: &[PathBuf],
) -> Result<(), String> {
    let primary = paths
        .first()
        .ok_or_else(|| "Download ownership requires at least one path".to_string())?;
    set_owned_paths_with_primary(app_handle, id, primary, paths)
}

pub fn set_owned_paths_with_primary<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    id: &str,
    primary: &Path,
    paths: &[PathBuf],
) -> Result<(), String> {
    if paths.is_empty() {
        return Err("Download ownership requires at least one path".to_string());
    }

    let canonical_primary = canonical_owned_path(app_handle, primary)?;
    let mut canonical_paths = Vec::with_capacity(paths.len());
    for path in paths {
        if std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir()) {
            return Err("Download ownership file path is a directory".to_string());
        }
        let canonical_path = canonical_owned_path(app_handle, path)?;
        if !canonical_paths
            .iter()
            .any(|existing: &PathBuf| crate::platform::paths_equal(existing, &canonical_path))
        {
            canonical_paths.push(canonical_path);
        }
    }

    let path_strings = canonical_paths
        .iter()
        .map(|path| path.to_string_lossy().to_string())
        .collect::<Vec<_>>();
    let database = app_handle.state::<crate::db::DbState>();
    let mut connection = database.lock()?;
    crate::db::set_ownership_paths(
        &mut connection,
        id,
        &canonical_primary.to_string_lossy(),
        &path_strings,
    )
}

pub fn set_owned_paths_with_primary_and_removal<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    id: &str,
    primary: &Path,
    paths: &[PathBuf],
    removal_paths: &[PathBuf],
) -> Result<(), String> {
    if paths.is_empty() {
        return Err("Download ownership requires at least one path".to_string());
    }

    let canonical_primary = canonical_owned_path(app_handle, primary)?;
    let canonical_paths = canonical_file_paths(app_handle, paths)?;
    let canonical_removal_paths = canonical_file_paths(app_handle, removal_paths)?;
    let mut current_paths = owned_paths_for_id(app_handle, id)?;
    if let Some(primary) = primary_path_for_id(app_handle, id)? {
        current_paths.push(primary);
    }
    let known_paths = known_primary_paths(app_handle)?;
    if canonical_removal_paths.iter().any(|candidate| {
        known_paths.iter().any(|known| {
            crate::platform::paths_equal(candidate, known)
                && !current_paths
                    .iter()
                    .any(|current| crate::platform::paths_equal(candidate, current))
        })
    }) {
        return Err(
            "Torrent removal would delete a file owned by another Firelink download".to_string(),
        );
    }
    let path_strings = canonical_paths
        .iter()
        .map(|path| path.to_string_lossy().to_string())
        .collect::<Vec<_>>();
    let removal_strings = canonical_removal_paths
        .iter()
        .map(|path| path.to_string_lossy().to_string())
        .collect::<Vec<_>>();
    let database = app_handle.state::<crate::db::DbState>();
    let mut connection = database.lock()?;
    crate::db::set_ownership_and_removal_paths(
        &mut connection,
        id,
        &canonical_primary.to_string_lossy(),
        &path_strings,
        &removal_strings,
    )
}

fn canonical_file_paths<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    paths: &[PathBuf],
) -> Result<Vec<PathBuf>, String> {
    let mut canonical_paths = Vec::with_capacity(paths.len());
    for path in paths {
        if std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir()) {
            return Err("Download ownership file path is a directory".to_string());
        }
        let canonical_path = canonical_owned_path(app_handle, path)?;
        if !canonical_paths
            .iter()
            .any(|existing: &PathBuf| crate::platform::paths_equal(existing, &canonical_path))
        {
            canonical_paths.push(canonical_path);
        }
    }
    Ok(canonical_paths)
}

fn canonical_owned_path<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    path: &Path,
) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err("Download ownership path must be absolute".to_string());
    }
    if path.components().any(|component| {
        matches!(
            component,
            std::path::Component::ParentDir | std::path::Component::CurDir
        )
    }) {
        return Err("Download ownership path traversal is not allowed".to_string());
    }
    if crate::path_has_symlink_component(path) {
        return Err("Download ownership path may not contain symlink components".to_string());
    }
    let canonical_path = crate::canonicalize_with_missing_components(path)
        .ok_or_else(|| "Download ownership path could not be canonicalized".to_string())?;
    if !crate::is_safe_path(&canonical_path, app_handle) {
        return Err("Download ownership path is outside an allowed download location".to_string());
    }
    Ok(canonical_path)
}

pub fn remove<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    id: &str,
) -> Result<(), String> {
    let database = app_handle.state::<crate::db::DbState>();
    let connection = database.lock()?;
    crate::db::remove_ownership(&connection, id)
}

pub fn clear_torrent_removal_paths<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    id: &str,
) -> Result<(), String> {
    let database = app_handle.state::<crate::db::DbState>();
    let connection = database.lock()?;
    crate::db::remove_torrent_removal_paths(&connection, id)
}

/// Clear a Torrent removal reservation only after every reserved path is
/// absent.  The reservation protects paths that Aria2 may still remove after
/// a terminal event has been observed; callers must not release it merely
/// because the daemon reported completion or failure.
pub fn clear_torrent_removal_paths_if_absent<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    id: &str,
) -> Result<bool, String> {
    let paths = torrent_removal_paths_for_id(app_handle, id)?;
    if paths.iter().any(|path| {
        !matches!(
            std::fs::symlink_metadata(path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound
        )
    }) {
        return Ok(false);
    }
    clear_torrent_removal_paths(app_handle, id)?;
    Ok(true)
}

pub fn torrent_removal_paths_for_id<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    id: &str,
) -> Result<Vec<PathBuf>, String> {
    let database = app_handle.state::<crate::db::DbState>();
    let connection = database.lock()?;
    crate::db::load_torrent_removal_paths(&connection, id)
        .map(|paths| paths.into_iter().map(PathBuf::from).collect())
}

pub fn primary_path_for_id<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    id: &str,
) -> Result<Option<PathBuf>, String> {
    Ok(load_records(app_handle)?
        .into_iter()
        .find(|record| record.id == id)
        .map(|record| PathBuf::from(record.primary_path)))
}

pub fn owned_paths_for_id<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    id: &str,
) -> Result<Vec<PathBuf>, String> {
    Ok(load_records(app_handle)?
        .into_iter()
        .find(|record| record.id == id)
        .map(|record| record.owned_paths.into_iter().map(PathBuf::from).collect())
        .unwrap_or_default())
}

/// Return only the paths owned by `id` (its primary path and any tracked
/// secondary owned paths). Only consults legacy queue path fabrication when
/// `id` has no authoritative ownership row yet, and excludes any path owned by
/// another download ID so unrelated user files or other downloads are never
/// exposed.
pub fn allowed_paths_for_id<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    id: &str,
) -> Result<Vec<PathBuf>, String> {
    let records = load_records(app_handle)?;
    let mut paths = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut other_owned = std::collections::HashSet::new();
    let mut has_authoritative_record = false;
    for record in records {
        if record.id == id {
            has_authoritative_record = true;
            for raw in std::iter::once(record.primary_path).chain(record.owned_paths.into_iter()) {
                let path = PathBuf::from(raw);
                if seen.insert(crate::platform::path_identity(&path)) {
                    paths.push(path);
                }
            }
        } else {
            for raw in std::iter::once(record.primary_path).chain(record.owned_paths.into_iter()) {
                other_owned.insert(crate::platform::path_identity(&PathBuf::from(raw)));
            }
        }
    }
    if !has_authoritative_record {
        for (legacy_id, path) in legacy_download_queue_path_records(app_handle)? {
            let identity = crate::platform::path_identity(&path);
            if legacy_id == id && !other_owned.contains(&identity) && seen.insert(identity) {
                paths.push(path);
            }
        }
    }
    Ok(paths)
}

pub fn sibling_owned_paths_in_dir<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    dir: &Path,
    excluded_primary: &Path,
) -> Vec<PathBuf> {
    let Some(database) = app_handle.try_state::<crate::db::DbState>() else {
        return Vec::new();
    };
    let Ok(connection) = database.lock() else {
        return Vec::new();
    };
    let Ok(records) = crate::db::load_ownership(&connection) else {
        return Vec::new();
    };
    let mut siblings = Vec::new();
    for (_id, primary_path, owned_paths) in records {
        if crate::platform::paths_equal(&PathBuf::from(&primary_path), excluded_primary) {
            continue;
        }
        for raw in std::iter::once(primary_path).chain(owned_paths.into_iter()) {
            let path = PathBuf::from(raw);
            if crate::platform::paths_equal(&path, excluded_primary) {
                continue;
            }
            if path
                .parent()
                .is_some_and(|parent| crate::platform::paths_equal(parent, dir))
            {
                siblings.push(path);
            }
        }
    }
    siblings
}

pub fn known_primary_paths<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
) -> Result<Vec<PathBuf>, String> {
    let mut paths: Vec<PathBuf> = load_records(app_handle)?
        .into_iter()
        .flat_map(|record| {
            std::iter::once(PathBuf::from(record.primary_path)).chain(
                record.owned_paths.into_iter().map(PathBuf::from),
            )
        })
        .collect();
    let mut seen: std::collections::HashSet<String> = paths
        .iter()
        .map(|path| crate::platform::path_identity(path))
        .collect();

    let database = app_handle.state::<crate::db::DbState>();
    let connection = database.lock()?;
    for (_, removal_paths) in crate::db::load_all_torrent_removal_paths(&connection)? {
        for path in removal_paths.into_iter().map(PathBuf::from) {
            if seen.insert(crate::platform::path_identity(&path)) {
                paths.push(path);
            }
        }
    }
    drop(connection);

    // Compatibility for downloads created before the backend-owned registry
    // existed. Import only the exact persisted queue paths.
    for (_, path) in legacy_download_queue_path_records(app_handle)? {
        if seen.insert(crate::platform::path_identity(&path)) {
            paths.push(path);
        }
    }

    Ok(paths)
}

/// Return the Firelink download that owns an exact output path, if any.
///
/// This is intentionally based on the persisted ownership registry rather
/// than on the visible download list. The renderer can be stale while a
/// queued/native lifecycle is being admitted, so duplicate replacement must
/// make this decision at the native boundary.
pub fn owner_for_path<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    path: &Path,
) -> Result<Option<String>, String> {
    let canonical = crate::canonicalize_with_missing_components(path)
        .ok_or_else(|| "Download target could not be canonicalized".to_string())?;
    let mut owners = Vec::new();
    for record in load_records(app_handle)? {
        let primary = PathBuf::from(&record.primary_path);
        if crate::platform::paths_equal(&primary, &canonical)
            || record
                .owned_paths
                .iter()
                .map(PathBuf::from)
                .any(|owned| crate::platform::paths_equal(&owned, &canonical))
        {
            owners.push(record.id);
        }
    }

    let database = app_handle.state::<crate::db::DbState>();
    let connection = database.lock()?;
    for (id, removal_paths) in crate::db::load_all_torrent_removal_paths(&connection)? {
        if removal_paths
            .into_iter()
            .map(PathBuf::from)
            .any(|removal| crate::platform::paths_equal(&removal, &canonical))
            && !owners.contains(&id)
        {
            owners.push(id);
        }
    }
    drop(connection);

    // Older rows may predate the ownership registry. They still represent
    // Firelink-owned targets and must not be downgraded to unmanaged disk
    // files merely because their migration record is absent.
    for (id, legacy_path) in legacy_download_queue_path_records(app_handle)? {
        if crate::platform::paths_equal(&legacy_path, &canonical) && !owners.contains(&id) {
            owners.push(id);
        }
    }

    match owners.len() {
        0 => Ok(None),
        1 => Ok(owners.pop()),
        _ => Err(format!(
            "Download target is claimed by multiple Firelink downloads: {}",
            owners.join(", ")
        )),
    }
}

fn load_records<R: tauri::Runtime>(app_handle: &tauri::AppHandle<R>) -> Result<Vec<DownloadOwnershipRecord>, String> {
    let database = app_handle.state::<crate::db::DbState>();
    let connection = database.lock()?;
    crate::db::load_ownership(&connection).map(|records| {
        records
            .into_iter()
            .map(|(id, primary_path, owned_paths)| DownloadOwnershipRecord {
                id,
                primary_path,
                owned_paths,
            })
            .collect()
    })
}

fn legacy_download_queue_path_records<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
) -> Result<Vec<(String, PathBuf)>, String> {
    let settings = crate::settings::load_settings(app_handle).ok();

    let downloads = {
        let database = app_handle.state::<crate::db::DbState>();
        let connection = database.lock()?;
        parse_legacy_download_items(crate::db::load_downloads(&connection)?)
    };

    let mut paths: Vec<(String, PathBuf)> = Vec::new();
    for download in downloads {
        let category = format!("{:?}", download.category);
        let mut destinations = Vec::new();

        if let Some(destination) = download
            .destination
            .clone()
            .filter(|destination| !destination.trim().is_empty())
        {
            destinations.push(destination);
        }

        let category_destination = settings.as_ref().map(|settings| {
            if !settings.category_subfolders_enabled {
                return settings.base_download_folder.clone();
            }
            settings
                .category_directory_overrides
                .get(&category)
                .cloned()
                .unwrap_or_else(|| {
                    let subfolder = settings
                        .category_subfolders
                        .get(&category)
                        .cloned()
                        .unwrap_or_else(|| category.clone());
                    let base = std::path::PathBuf::from(&settings.base_download_folder);
                    let destination = if subfolder.is_empty() {
                        base
                    } else {
                        base.join(subfolder)
                    };
                    destination.to_string_lossy().to_string()
                })
        });
        let default_destination = settings
            .as_ref()
            .map(|settings| settings.base_download_folder.clone());

        if destinations.is_empty() {
            let fallback_destination = category_destination.clone().or(default_destination.clone());
            if let Some(destination) = fallback_destination {
                destinations.push(destination);
            }
        }

        if matches!(download.status, crate::ipc::DownloadStatus::Completed) {
            if let Some(destination) = category_destination {
                destinations.push(destination);
            }
            if let Some(destination) = default_destination {
                destinations.push(destination);
            }
            destinations.push("~/Downloads".to_string());
        }

        for destination in destinations {
            if let Ok(path) = expected_primary_path(app_handle, &destination, &download.file_name) {
                if !paths.iter().any(|(id, existing)| {
                    id == &download.id && crate::platform::paths_equal(existing, &path)
                }) {
                    paths.push((download.id.clone(), path));
                }
            }
        }
    }

    Ok(paths)
}

fn parse_legacy_download_items(values: Vec<String>) -> Vec<crate::ipc::DownloadItem> {
    values
        .into_iter()
        .filter_map(|value| match serde_json::from_str::<crate::ipc::DownloadItem>(&value) {
            Ok(download) => Some(download),
            Err(error) => {
                log::warn!("Skipping malformed download ownership record: {error}");
                None
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{canonical_download_filename, parse_legacy_download_items};
    use serde_json::json;

    #[test]
    fn canonicalizes_untrusted_download_filenames() {
        assert_eq!(
            canonical_download_filename("../folder/video?.mp4"),
            "video-.mp4"
        );
        assert_eq!(canonical_download_filename(" report. "), "report");
        assert_eq!(canonical_download_filename(".."), "download");
        assert_eq!(canonical_download_filename("CON.txt"), "CON-.txt");
        assert_eq!(canonical_download_filename("lpt9"), "lpt9-");
    }

    #[test]
    fn truncates_long_filenames_by_utf8_bytes_and_preserves_extension() {
        let filename = canonical_download_filename(&format!("{}.mp4", "title ".repeat(100)));

        assert!(filename.len() <= 255);
        assert!(filename.ends_with(".mp4"));
        assert!(filename.contains('…'));
    }

    #[test]
    fn truncates_multibyte_filenames_at_character_boundaries() {
        let filename = canonical_download_filename(&format!("{}.mkv", "😀".repeat(100)));

        assert!(filename.len() <= 255);
        assert!(filename.ends_with(".mkv"));
        assert!(!filename.contains('\u{fffd}'));
    }

    #[test]
    fn malformed_legacy_download_does_not_block_valid_ownership_records() {
        let valid = json!({
            "id": "download-1",
            "url": "https://example.com/file",
            "fileName": "file",
            "status": "completed",
            "category": "Other",
            "dateAdded": ""
        })
        .to_string();

        let downloads = parse_legacy_download_items(vec!["not-json".to_string(), valid]);

        assert_eq!(downloads.len(), 1);
        assert_eq!(downloads[0].id, "download-1");
    }

    #[test]
    fn allowed_paths_for_id_isolates_records_per_download() {
        use tauri::Manager;

        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        let storage_root = tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap();
        let storage_layout = crate::storage::StorageLayout::resolve(
            app.handle(),
            crate::storage::StorageMode::Portable {
                root: storage_root.path().to_path_buf(),
            },
        )
        .unwrap();
        app.manage(crate::db::init(&storage_layout).unwrap());

        let file_a = storage_root.path().join("a.bin");
        let extra_a = storage_root.path().join("a.extra.bin");
        let file_b = storage_root.path().join("b.bin");
        {
            let db = app.state::<crate::db::DbState>();
            let mut conn = db.lock().unwrap();
            crate::db::set_ownership_paths(
                &mut conn,
                "dl-a",
                &file_a.to_string_lossy(),
                &[
                    file_a.to_string_lossy().into_owned(),
                    extra_a.to_string_lossy().into_owned(),
                ],
            )
            .unwrap();
            crate::db::set_ownership_paths(
                &mut conn,
                "dl-b",
                &file_b.to_string_lossy(),
                &[file_b.to_string_lossy().into_owned()],
            )
            .unwrap();
        }

        let allowed_a = super::allowed_paths_for_id(app.handle(), "dl-a").unwrap();
        assert!(allowed_a.contains(&file_a));
        assert!(allowed_a.contains(&extra_a));
        assert!(!allowed_a.contains(&file_b));

        // Unknown download ID must NEVER fall back to another download's files.
        let allowed_unknown = super::allowed_paths_for_id(app.handle(), "dl-unknown").unwrap();
        assert!(allowed_unknown.is_empty());

        // When an authoritative ownership record exists for a completed download,
        // allowed_paths_for_id must NOT also expose fabricated legacy ~/Downloads paths.
        {
            let db = app.state::<crate::db::DbState>();
            let mut conn = db.lock().unwrap();
            let downloads_json = serde_json::json!([
                {
                    "id": "dl-a",
                    "url": "https://example.com/a.bin",
                    "fileName": "a.bin",
                    "status": "completed",
                    "category": "Other",
                    "destination": storage_root.path().to_string_lossy(),
                    "dateAdded": ""
                },
                {
                    "id": "dl-legacy-collision",
                    "url": "https://example.com/b.bin",
                    "fileName": "b.bin",
                    "status": "downloading",
                    "category": "Other",
                    "destination": storage_root.path().to_string_lossy(),
                    "dateAdded": ""
                }
            ])
            .to_string();
            crate::db::replace_downloads(&mut conn, &downloads_json, true).unwrap();
        }
        let allowed_a_after = super::allowed_paths_for_id(app.handle(), "dl-a").unwrap();
        assert_eq!(allowed_a_after.len(), 2);
        assert!(allowed_a_after.contains(&file_a));
        assert!(allowed_a_after.contains(&extra_a));

        let allowed_collision =
            super::allowed_paths_for_id(app.handle(), "dl-legacy-collision").unwrap();
        assert!(!allowed_collision.contains(&file_b));
    }
}
