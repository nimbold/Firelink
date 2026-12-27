use serde::Serialize;
use sha1::{Digest as _, Sha1};
use sha2::{Sha256, Sha384, Sha512};
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::Manager;
use ts_rs::TS;

const READ_BUFFER_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChecksumAlgorithm {
    Sha256,
    Sha512,
    Sha384,
    Sha1,
    Md5,
}

impl ChecksumAlgorithm {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "sha-256" | "sha256" => Ok(Self::Sha256),
            "sha-512" | "sha512" => Ok(Self::Sha512),
            "sha-384" | "sha384" => Ok(Self::Sha384),
            "sha-1" | "sha1" => Ok(Self::Sha1),
            "md5" => Ok(Self::Md5),
            _ => Err("Unsupported checksum algorithm. Choose SHA-256, SHA-512, SHA-384, SHA-1, or MD5.".to_string()),
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Sha256 => "SHA-256",
            Self::Sha512 => "SHA-512",
            Self::Sha384 => "SHA-384",
            Self::Sha1 => "SHA-1",
            Self::Md5 => "MD5",
        }
    }

    pub fn expected_hex_len(self) -> usize {
        match self {
            Self::Sha256 => 64,
            Self::Sha512 => 128,
            Self::Sha384 => 96,
            Self::Sha1 => 40,
            Self::Md5 => 32,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/bindings/")]
pub struct ChecksumVerificationResult {
    pub algorithm: String,
    pub actual_digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expected_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub matches: Option<bool>,
    #[ts(type = "number")]
    pub file_bytes: u64,
}

fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

const MAX_EXPECTED_DIGEST_INPUT_BYTES: usize = 4096;

fn parse_algorithm_label(raw: &str) -> Option<ChecksumAlgorithm> {
    let trimmed = raw.trim();
    let head = trimmed
        .split(['(', ' ', '\t'])
        .next()
        .unwrap_or(trimmed)
        .trim();
    ChecksumAlgorithm::parse(head).ok()
}

fn normalize_expected_digest(
    algorithm: ChecksumAlgorithm,
    expected: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(raw) = expected.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if raw.len() > MAX_EXPECTED_DIGEST_INPUT_BYTES {
        return Err(format!(
            "Expected {} digest must be exactly {} hexadecimal characters.",
            algorithm.display_name(),
            algorithm.expected_hex_len()
        ));
    }
    // Strip GNU coreutils leading `\` escape prefix (`\<hex>  file\\name`).
    let unescaped = raw.strip_prefix('\\').unwrap_or(raw).trim();
    let mut declared_algorithm: Option<ChecksumAlgorithm> = None;
    let extracted = if let Some((lhs, rhs)) = unescaped.split_once(':') {
        if let Some(parsed_algo) = ChecksumAlgorithm::parse(lhs.trim()).ok() {
            declared_algorithm = Some(parsed_algo);
            rhs.trim().split_whitespace().next().unwrap_or(rhs.trim())
        } else if let Some((eq_lhs, eq_rhs)) = unescaped.rsplit_once('=') {
            if let Some(parsed_algo) = parse_algorithm_label(eq_lhs) {
                declared_algorithm = Some(parsed_algo);
                eq_rhs
                    .trim()
                    .split_whitespace()
                    .next()
                    .unwrap_or(eq_rhs.trim())
            } else {
                unescaped.split_whitespace().next().unwrap_or(unescaped)
            }
        } else {
            unescaped.split_whitespace().next().unwrap_or(unescaped)
        }
    } else if let Some((eq_lhs, eq_rhs)) = unescaped.rsplit_once('=') {
        // Match `SHA-256=<hex>`, BSD `SHA256 (file=1.iso) = <hex>`, and
        // OpenSSL `SHA256(file=1.iso)= <hex>`, without misparsing
        // `<hex>  file=name.iso` where `=` belongs to the filename.
        if let Some(parsed_algo) = parse_algorithm_label(eq_lhs) {
            declared_algorithm = Some(parsed_algo);
            eq_rhs
                .trim()
                .split_whitespace()
                .next()
                .unwrap_or(eq_rhs.trim())
        } else {
            unescaped.split_whitespace().next().unwrap_or(unescaped)
        }
    } else {
        // Standard `sha256sum` / `shasum` output: `<hex>  filename` or `<hex> *filename`.
        unescaped.split_whitespace().next().unwrap_or(unescaped)
    };
    if let Some(declared) = declared_algorithm {
        if declared != algorithm {
            return Err(format!(
                "Expected digest uses {}, which does not match selected algorithm {}.",
                declared.display_name(),
                algorithm.display_name()
            ));
        }
    }
    let expected_len = algorithm.expected_hex_len();
    let candidate_raw = extracted.trim();
    if candidate_raw.len() != expected_len
        || !candidate_raw.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(format!(
            "Expected {} digest must be exactly {} hexadecimal characters.",
            algorithm.display_name(),
            expected_len
        ));
    }
    Ok(Some(candidate_raw.to_ascii_lowercase()))
}

/// Minimal RFC 1321 MD5 digest for post-download checksum inspection without
/// adding another external crate dependency.
struct Md5Hasher {
    state: [u32; 4],
    total_len: u64,
    buffer: [u8; 64],
    buffer_len: usize,
}

impl Md5Hasher {
    fn new() -> Self {
        Self {
            state: [0x6745_2301, 0xefcd_ab89, 0x98ba_dcfe, 0x1032_5476],
            total_len: 0,
            buffer: [0; 64],
            buffer_len: 0,
        }
    }

    fn update(&mut self, mut input: &[u8]) {
        self.total_len = self.total_len.wrapping_add(input.len() as u64);
        if self.buffer_len > 0 {
            let need = 64 - self.buffer_len;
            if input.len() < need {
                self.buffer[self.buffer_len..self.buffer_len + input.len()].copy_from_slice(input);
                self.buffer_len += input.len();
                return;
            }
            self.buffer[self.buffer_len..64].copy_from_slice(&input[..need]);
            let block = self.buffer;
            self.compress(&block);
            self.buffer_len = 0;
            input = &input[need..];
        }
        while input.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&input[..64]);
            self.compress(&block);
            input = &input[64..];
        }
        if !input.is_empty() {
            self.buffer[..input.len()].copy_from_slice(input);
            self.buffer_len = input.len();
        }
    }

    fn finalize(mut self) -> [u8; 16] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.update(&[0x80]);
        if self.buffer_len > 56 {
            let pad = [0u8; 64];
            let rem = 64 - self.buffer_len;
            self.update(&pad[..rem]);
        }
        let pad = [0u8; 56];
        let rem = 56 - self.buffer_len;
        if rem > 0 {
            self.buffer[self.buffer_len..56].copy_from_slice(&pad[..rem]);
        }
        self.buffer[56..64].copy_from_slice(&bit_len.to_le_bytes());
        let block = self.buffer;
        self.compress(&block);

        let mut out = [0u8; 16];
        for (index, word) in self.state.iter().enumerate() {
            out[index * 4..(index + 1) * 4].copy_from_slice(&word.to_le_bytes());
        }
        out
    }

    fn compress(&mut self, block: &[u8; 64]) {
        const S: [u32; 64] = [
            7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
            5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
            4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
            6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
        ];
        const K: [u32; 64] = [
            0xd76a_a478, 0xe8c7_b756, 0x2420_70db, 0xc1bd_ceee,
            0xf57c_0faf, 0x4787_c62a, 0xa830_4613, 0xfd46_9501,
            0x6980_98d8, 0x8b44_f7af, 0xffff_5bb1, 0x895c_d7be,
            0x6b90_1122, 0xfd98_7193, 0xa679_438e, 0x49b4_0821,
            0xf61e_2562, 0xc040_b340, 0x265e_5a51, 0xe9b6_c7aa,
            0xd62f_105d, 0x0244_1453, 0xd8a1_e681, 0xe7d3_fbc8,
            0x21e1_cde6, 0xc337_07d6, 0xf4d5_0d87, 0x455a_14ed,
            0xa9e3_e905, 0xfcef_a3f8, 0x676f_02d9, 0x8d2a_4c8a,
            0xfffa_3942, 0x8771_f681, 0x6d9d_6122, 0xfde5_380c,
            0xa4be_ea44, 0x4bde_cfa9, 0xf6bb_4b60, 0xbebf_bc70,
            0x289b_7ec6, 0xeaa1_27fa, 0xd4ef_3085, 0x0488_1d05,
            0xd9d4_d039, 0xe6db_99e5, 0x1fa2_7cf8, 0xc4ac_5665,
            0xf429_2244, 0x432a_ff97, 0xab94_23a7, 0xfc93_a039,
            0x655b_59c3, 0x8f0c_cc92, 0xffef_f47d, 0x8584_5dd1,
            0x6fa8_7e4f, 0xfe2c_e6e0, 0xa301_4314, 0x4e08_11a1,
            0xf753_7e82, 0xbd3a_f235, 0x2ad7_d2bb, 0xeb86_d391,
        ];

        let mut words = [0u32; 16];
        for (index, chunk) in block.chunks_exact(4).enumerate() {
            words[index] = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }

        let [mut a, mut b, mut c, mut d] = self.state;
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | ((!b) & d), i),
                16..=31 => ((d & b) | ((!d) & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | (!d)), (7 * i) % 16),
            };
            let temp = d;
            d = c;
            c = b;
            let sum = a
                .wrapping_add(f)
                .wrapping_add(K[i])
                .wrapping_add(words[g]);
            b = b.wrapping_add(sum.rotate_left(S[i]));
            a = temp;
        }

        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
    }
}

#[cfg(target_os = "macos")]
fn verify_opened_file_path(file: &File, expected_canonical: &Path) -> Result<(), String> {
    use std::ffi::CStr;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::AsRawFd;
    let mut buf = vec![0u8; libc::PATH_MAX as usize];
    let rc = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, buf.as_mut_ptr()) };
    if rc == -1 {
        return Err("Could not verify opened file path for checksum verification.".to_string());
    }
    let nul_pos = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    let cstr = CStr::from_bytes_with_nul(&buf[..=nul_pos.min(buf.len() - 1)])
        .map_err(|_| "Could not verify opened file path for checksum verification.".to_string())?;
    let opened_path = Path::new(std::ffi::OsStr::from_bytes(cstr.to_bytes()));
    if !crate::platform::paths_equal(opened_path, expected_canonical) {
        return Err("Refusing to compute checksum across a symbolic link.".to_string());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn verify_opened_file_path(file: &File, expected_canonical: &Path) -> Result<(), String> {
    use std::os::unix::io::AsRawFd;
    let fd_link = format!("/proc/self/fd/{}", file.as_raw_fd());
    let opened_path = std::fs::read_link(&fd_link)
        .map_err(|_| "Could not verify opened file path for checksum verification.".to_string())?;
    if !crate::platform::paths_equal(&opened_path, expected_canonical) {
        return Err("Refusing to compute checksum across a symbolic link.".to_string());
    }
    Ok(())
}

#[cfg(windows)]
fn windows_is_symlink_or_mount_point(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
    const IO_REPARSE_TAG_SYMLINK: u32 = 0xA000_000C;

    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() {
        return true;
    }
    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
        return false;
    }
    #[repr(C)]
    struct Win32FindDataW {
        file_attributes: u32,
        creation_time: [u32; 2],
        last_access_time: [u32; 2],
        last_write_time: [u32; 2],
        file_size_high: u32,
        file_size_low: u32,
        reserved0: u32,
        reserved1: u32,
        file_name: [u16; 260],
        alternate_file_name: [u16; 14],
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn FindFirstFileW(lp_file_name: *const u16, lp_find_file_data: *mut Win32FindDataW) -> isize;
        fn FindClose(h_find_file: isize) -> i32;
    }
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut data: Win32FindDataW = unsafe { std::mem::zeroed() };
    let handle = unsafe { FindFirstFileW(wide.as_ptr(), &mut data) };
    if handle == -1 {
        // Fail closed when reparse tag cannot be inspected.
        return true;
    }
    unsafe {
        FindClose(handle);
    }
    matches!(
        data.reserved0,
        IO_REPARSE_TAG_SYMLINK | IO_REPARSE_TAG_MOUNT_POINT
    )
}

#[cfg(windows)]
fn verify_opened_file_path(file: &File, expected_canonical: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFinalPathNameByHandleW(
            h_file: *mut std::ffi::c_void,
            lpsz_file_path: *mut u16,
            cch_file_path: u32,
            dw_flags: u32,
        ) -> u32;
    }
    let mut buf = vec![0u16; 4096];
    let len = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle() as *mut std::ffi::c_void,
            buf.as_mut_ptr(),
            buf.len() as u32,
            0,
        )
    };
    if len == 0 || (len as usize) >= buf.len() {
        return Err("Could not verify opened file path for checksum verification.".to_string());
    }
    let opened_path = PathBuf::from(std::ffi::OsString::from_wide(&buf[..len as usize]));
    if !crate::platform::paths_equal(&opened_path, expected_canonical) {
        return Err("Refusing to compute checksum across a symbolic link.".to_string());
    }
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn verify_opened_file_path(_file: &File, _expected_canonical: &Path) -> Result<(), String> {
    Ok(())
}

fn open_regular_file_nofollow(path: &Path) -> Result<File, String> {
    #[cfg(windows)]
    {
        if crate::path_has_symbolic_link_component(path) || windows_is_symlink_or_mount_point(path) {
            return Err("Refusing to compute checksum across a symbolic link.".to_string());
        }
    }
    #[cfg(not(windows))]
    {
        if crate::path_has_symlink_component(path) {
            return Err("Refusing to compute checksum across a symbolic link.".to_string());
        }
    }
    let meta = std::fs::symlink_metadata(path)
        .map_err(|error| format!("Could not access file for checksum verification: {error}"))?;
    if meta.file_type().is_symlink() {
        return Err("Refusing to compute checksum for a symbolic link.".to_string());
    }
    if !meta.is_file() {
        return Err("Checksum verification is available only for regular files.".to_string());
    }
    let expected_canonical = std::fs::canonicalize(path)
        .map_err(|error| format!("Could not access file for checksum verification: {error}"))?;

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // O_NONBLOCK prevents blocking indefinitely if the path is swapped for
        // a named pipe (FIFO) between metadata check and open().
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options
        .open(path)
        .map_err(|error| format!("Could not open file for checksum verification: {error}"))?;
    let opened_meta = file
        .metadata()
        .map_err(|error| format!("Could not inspect opened file for checksum verification: {error}"))?;
    #[cfg(not(windows))]
    if crate::metadata_is_link_or_reparse(&opened_meta) {
        return Err("Refusing to compute checksum for a symbolic link.".to_string());
    }
    if !opened_meta.is_file() {
        return Err("Checksum verification is available only for regular files.".to_string());
    }
    // Verify the opened kernel handle resolves to the exact authorized path,
    // closing intermediate-directory symlink/junction TOCTOU races without
    // breaking Windows OneDrive Files On-Demand cloud placeholders.
    verify_opened_file_path(&file, &expected_canonical)?;
    Ok(file)
}

fn authorize_checksum_target(
    requested: &Path,
    allowed_paths: &[PathBuf],
) -> Result<PathBuf, String> {
    #[cfg(windows)]
    let has_forbidden_link = |candidate: &Path| {
        crate::path_has_symbolic_link_component(candidate)
            || windows_is_symlink_or_mount_point(candidate)
    };
    #[cfg(not(windows))]
    let has_forbidden_link = |candidate: &Path| crate::path_has_symlink_component(candidate);

    if has_forbidden_link(requested) {
        return Err("Refusing to compute checksum across a symbolic link.".to_string());
    }
    let canonical_requested = std::fs::canonicalize(requested)
        .map_err(|error| format!("Could not access file for checksum verification: {error}"))?;
    let authorized = allowed_paths.iter().any(|allowed| {
        !has_forbidden_link(allowed)
            && std::fs::canonicalize(allowed)
                .is_ok_and(|canonical_allowed| {
                    crate::platform::paths_equal(&canonical_allowed, &canonical_requested)
                })
    });
    if !authorized {
        return Err("File path is not owned by this download.".to_string());
    }
    Ok(canonical_requested)
}

fn read_all_into(file: &mut File, mut on_chunk: impl FnMut(&[u8])) -> Result<u64, String> {
    let mut buffer = vec![0u8; READ_BUFFER_BYTES];
    let mut total_bytes = 0u64;
    loop {
        match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                total_bytes += read as u64;
                on_chunk(&buffer[..read]);
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(format!("Failed while reading file: {error}")),
        }
    }
    Ok(total_bytes)
}

pub fn compute_file_checksum(
    path: &Path,
    algorithm: ChecksumAlgorithm,
    expected: Option<&str>,
) -> Result<ChecksumVerificationResult, String> {
    let expected_digest = normalize_expected_digest(algorithm, expected)?;
    let mut file = open_regular_file_nofollow(path)?;

    let (actual_digest, total_bytes) = match algorithm {
        ChecksumAlgorithm::Sha256 => {
            let mut hasher = Sha256::new();
            let bytes = read_all_into(&mut file, |chunk| hasher.update(chunk))?;
            (encode_hex(&hasher.finalize()), bytes)
        }
        ChecksumAlgorithm::Sha512 => {
            let mut hasher = Sha512::new();
            let bytes = read_all_into(&mut file, |chunk| hasher.update(chunk))?;
            (encode_hex(&hasher.finalize()), bytes)
        }
        ChecksumAlgorithm::Sha384 => {
            let mut hasher = Sha384::new();
            let bytes = read_all_into(&mut file, |chunk| hasher.update(chunk))?;
            (encode_hex(&hasher.finalize()), bytes)
        }
        ChecksumAlgorithm::Sha1 => {
            let mut hasher = Sha1::new();
            let bytes = read_all_into(&mut file, |chunk| hasher.update(chunk))?;
            (encode_hex(&hasher.finalize()), bytes)
        }
        ChecksumAlgorithm::Md5 => {
            let mut hasher = Md5Hasher::new();
            let bytes = read_all_into(&mut file, |chunk| hasher.update(chunk))?;
            (encode_hex(&hasher.finalize()), bytes)
        }
    };

    let matches = expected_digest
        .as_deref()
        .map(|expected| actual_digest.eq_ignore_ascii_case(expected));

    Ok(ChecksumVerificationResult {
        algorithm: algorithm.display_name().to_string(),
        actual_digest,
        expected_digest,
        matches,
        file_bytes: total_bytes,
    })
}

#[tauri::command]
pub async fn compute_download_checksum(
    caller: tauri::WebviewWindow,
    app_handle: tauri::AppHandle,
    download_id: String,
    destination: String,
    filename: String,
    algorithm: String,
    expected_digest: Option<String>,
) -> Result<ChecksumVerificationResult, String> {
    let registry = app_handle.state::<crate::properties_window::PropertiesWindowRegistry>();
    crate::properties_window::ensure_properties_or_main(&caller, &registry, &download_id)?;

    let parsed_algorithm = ChecksumAlgorithm::parse(&algorithm)?;
    let raw_trimmed = filename.trim();
    if raw_trimmed.is_empty()
        || raw_trimmed == "."
        || raw_trimmed == ".."
        || raw_trimmed.contains('\0')
        || raw_trimmed.contains('/')
        || raw_trimmed.contains('\\')
    {
        return Err("Invalid filename for checksum verification.".to_string());
    }
    let safe_filename = crate::download_ownership::canonical_download_filename(raw_trimmed);
    let resolved_dir = crate::resolve_path(destination.trim(), &app_handle);
    let target_path = resolved_dir.join(&safe_filename);
    if !crate::is_safe_path(&target_path, &app_handle) {
        return Err("Path traversal blocked.".to_string());
    }

    let allowed_paths = crate::download_ownership::allowed_paths_for_id(&app_handle, &download_id)?;
    let authorized_path = authorize_checksum_target(&target_path, &allowed_paths)?;

    tokio::task::spawn_blocking(move || {
        compute_file_checksum(&authorized_path, parsed_algorithm, expected_digest.as_deref())
    })
    .await
    .map_err(|error| format!("Checksum verification task failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn md5_hex(input: &[u8]) -> String {
        let mut hasher = Md5Hasher::new();
        hasher.update(input);
        encode_hex(&hasher.finalize())
    }

    #[test]
    fn md5_matches_rfc_1321_test_vectors() {
        assert_eq!(md5_hex(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex(b"a"), "0cc175b9c0f1b6a831c399e269772661");
        assert_eq!(md5_hex(b"abc"), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(
            md5_hex(b"message digest"),
            "f96b697d7cb7938d525a2f31aaf161d0"
        );
        assert_eq!(
            md5_hex(b"abcdefghijklmnopqrstuvwxyz"),
            "c3fcd3d76192e4007dfb496cca67e13b"
        );
        assert_eq!(
            md5_hex(b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"),
            "d174ab98d277d9f5a5611c2c9f419d9f"
        );
        assert_eq!(
            md5_hex(b"12345678901234567890123456789012345678901234567890123456789012345678901234567890"),
            "57edf4a22be3c955ac49da2e2107b67a"
        );
    }

    #[test]
    fn computes_and_verifies_sha256_and_sha1_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonical tempdir");
        let file_path = root.join("sample.bin");
        std::fs::write(&file_path, b"hello firelink").expect("write temp");

        let sha256 = compute_file_checksum(
            &file_path,
            ChecksumAlgorithm::Sha256,
            Some("SHA-256=34D9D9E5C935243C77CFEE7742B8D4B7B2B15403B562709B9C88530578859E88"),
        )
        .expect("sha256");
        assert_eq!(sha256.algorithm, "SHA-256");
        assert_eq!(sha256.file_bytes, 14);
        assert_eq!(sha256.matches, Some(false));

        let matching = compute_file_checksum(
            &file_path,
            ChecksumAlgorithm::Sha256,
            Some(&sha256.actual_digest.to_uppercase()),
        )
        .expect("matching sha256");
        assert_eq!(matching.matches, Some(true));

        // Also accept standard sha256sum, BSD checksum, and algo:hex formats.
        let sum_format = format!("{}  file=name.bin", sha256.actual_digest);
        assert_eq!(
            compute_file_checksum(&file_path, ChecksumAlgorithm::Sha256, Some(&sum_format))
                .expect("sha256sum format")
                .matches,
            Some(true)
        );
        let bsd_format = format!("SHA256 (sample.bin) = {}", sha256.actual_digest);
        assert_eq!(
            compute_file_checksum(&file_path, ChecksumAlgorithm::Sha256, Some(&bsd_format))
                .expect("BSD checksum format")
                .matches,
            Some(true)
        );
        let colon_format = format!("sha256:{}", sha256.actual_digest);
        assert_eq!(
            compute_file_checksum(&file_path, ChecksumAlgorithm::Sha256, Some(&colon_format))
                .expect("colon checksum format")
                .matches,
            Some(true)
        );

        let sha1 = compute_file_checksum(&file_path, ChecksumAlgorithm::Sha1, None).expect("sha1");
        assert_eq!(sha1.actual_digest.len(), 40);
        assert_eq!(sha1.matches, None);
    }

    #[test]
    fn rejects_invalid_expected_digest_length() {
        let temp = tempfile::NamedTempFile::new().expect("temp file");
        std::fs::write(temp.path(), b"abc").expect("write");
        let err = compute_file_checksum(temp.path(), ChecksumAlgorithm::Sha256, Some("deadbeef"))
            .unwrap_err();
        assert!(err.contains("64 hexadecimal"));
    }

    #[test]
    fn normalizes_diverse_checksum_formats_and_rejects_mismatched_algorithms() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonical tempdir");
        let file_path = root.join("sample.bin");
        std::fs::write(&file_path, b"hello firelink").expect("write temp");
        let digest = compute_file_checksum(&file_path, ChecksumAlgorithm::Sha256, None)
            .expect("sha256")
            .actual_digest;

        for formatted in [
            format!("SHA256 (file=1.iso) = {digest}"),
            format!("SHA256(sample.bin)= {digest}"),
            format!("sha256:{digest}  file=name.iso"),
            format!("\\{digest}  sample.bin"),
        ] {
            let res = compute_file_checksum(&file_path, ChecksumAlgorithm::Sha256, Some(&formatted))
                .unwrap_or_else(|e| panic!("failed to parse {formatted:?}: {e}"));
            assert_eq!(res.matches, Some(true), "mismatch for {formatted:?}");
        }

        // Algorithm label mismatch must be rejected even if hex length matches.
        let mismatch = format!("MD5={digest}");
        let err = compute_file_checksum(&file_path, ChecksumAlgorithm::Sha256, Some(&mismatch))
            .unwrap_err();
        assert!(err.contains("MD5") && err.contains("SHA-256"), "unexpected error: {err}");
    }

    #[cfg(unix)]
    #[test]
    fn rejects_unix_fifo_without_blocking() {
        use std::ffi::CString;
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonical tempdir");
        let fifo_path = root.join("pipe.fifo");
        let c_path = CString::new(fifo_path.to_str().unwrap()).unwrap();
        let rc = unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) };
        assert_eq!(rc, 0, "mkfifo failed");

        let err = compute_file_checksum(&fifo_path, ChecksumAlgorithm::Sha256, None).unwrap_err();
        assert!(err.contains("regular file"), "unexpected fifo error: {err}");
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_targets_and_unowned_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = std::fs::canonicalize(dir.path()).expect("canonical tempdir");
        let real = root.join("real.bin");
        let other = root.join("other.bin");
        let link = root.join("link.bin");
        let link_dir = root.join("linkdir");
        let sub = root.join("sub");
        std::fs::create_dir(&sub).expect("mkdir");
        let sub_file = sub.join("nested.bin");
        std::fs::write(&real, b"abc").expect("write");
        std::fs::write(&other, b"xyz").expect("write other");
        std::fs::write(&sub_file, b"nested").expect("write sub");
        std::os::unix::fs::symlink(&real, &link).expect("symlink");
        std::os::unix::fs::symlink(&sub, &link_dir).expect("symlink dir");

        let err = compute_file_checksum(&link, ChecksumAlgorithm::Sha256, None).unwrap_err();
        assert!(err.contains("symbolic link"));

        let dir_err = compute_file_checksum(&link_dir.join("nested.bin"), ChecksumAlgorithm::Sha256, None)
            .unwrap_err();
        assert!(dir_err.contains("symbolic link"));

        let unowned_err = authorize_checksum_target(&other, &[real.clone()]).unwrap_err();
        assert!(unowned_err.contains("not owned"));

        let owned = authorize_checksum_target(&real, &[real.clone()]).expect("owned target");
        assert_eq!(owned, std::fs::canonicalize(&real).unwrap());
    }
}
