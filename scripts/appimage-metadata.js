import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const APPIMAGE_REPOSITORY = 'nimbold/Firelink';
export const APPIMAGE_HOMEPAGE = `https://github.com/${APPIMAGE_REPOSITORY}`;
export const APPIMAGE_NAME = 'Firelink';
export const LINUX_DESKTOP_CATEGORIES = 'Network;FileTransfer;';
export const APPRUN_ENV_SANITIZER_MARKER = '# firelink:sanitize-stale-appimage-env';

const APPRUN_THIS_DIR_RAW_LINE = /^this_dir="\$\(readlink -f "\$\(dirname "\$0"\)"\)"$/m;
const APPRUN_THIS_DIR_SAFE_LINE_TEXT = 'this_dir="$(LD_LIBRARY_PATH= command -p readlink -f "$(LD_LIBRARY_PATH= command -p dirname "$0")")"';
const APPRUN_THIS_DIR_SAFE_LINE = /^this_dir="\$\(LD_LIBRARY_PATH= command -p readlink -f "\$\(LD_LIBRARY_PATH= command -p dirname "\$0"\)"\)"$/m;
const APPRUN_GTK_HOOK_LINE = /^[\t ]*source[\t ]+"\$this_dir"\/apprun-hooks\/"linuxdeploy-plugin-gtk\.sh"(?=[\t ]|$)/m;
const APPRUN_WRAPPED_EXEC_LINE = /^[\t ]*exec[\t ]+"?\$this_dir"?\/AppRun\.wrapped(?=[\t ]|$)/m;

const APPRUN_ENV_SANITIZER_BLOCK = `${APPRUN_ENV_SANITIZER_MARKER}
# Older AppImage releases (v1.6.0/v1.6.1) call Tauri's request_restart()
# without clearing the previous mount's APPDIR-scoped environment. Strip stale
# mount paths using bash builtins before sourcing the GTK hook or launching
# AppRun.wrapped so dbus-send/gsettings/GTK never read an unmounting AppImage.
# Keep APPIMAGE intact so this instance still detects itself for future updates.
_firelink_old_appdir="\${APPDIR-}"
while [ -n "$_firelink_old_appdir" ] && [ "$_firelink_old_appdir" != "/" ] && [ "\${_firelink_old_appdir%/}" != "$_firelink_old_appdir" ]; do
  _firelink_old_appdir="\${_firelink_old_appdir%/}"
done
_firelink_tmp="\${TMPDIR:-/tmp}"
while [ -n "$_firelink_tmp" ] && [ "$_firelink_tmp" != "/" ] && [ "\${_firelink_tmp%/}" != "$_firelink_tmp" ]; do
  _firelink_tmp="\${_firelink_tmp%/}"
done
_firelink_this_dir="\${this_dir-}"
while [ -n "$_firelink_this_dir" ] && [ "$_firelink_this_dir" != "/" ] && [ "\${_firelink_this_dir%/}" != "$_firelink_this_dir" ]; do
  _firelink_this_dir="\${_firelink_this_dir%/}"
done
_firelink_is_stale_appdir_path() {
  local _candidate="$1"
  [ -n "$_candidate" ] || return 1
  if [ -n "$_firelink_this_dir" ] && [ "$_firelink_this_dir" != "/" ] && { [ "$_candidate" = "$_firelink_this_dir" ] || [[ "$_candidate" == "$_firelink_this_dir"/* ]]; }; then
    return 1
  fi
  case "$_candidate" in
    /tmp/.mount_*|/tmp/appimage_extracted_*|/var/tmp/.mount_*|/var/tmp/appimage_extracted_*) return 0 ;;
  esac
  if [ -n "$_firelink_tmp" ] && [ "$_firelink_tmp" != "/" ]; then
    case "$_firelink_tmp" in
      /*)
        case "$_candidate" in
          "$_firelink_tmp"/.mount_*|"$_firelink_tmp"/appimage_extracted_*) return 0 ;;
        esac
        ;;
    esac
  fi
  if [ -n "$_firelink_old_appdir" ] && [ "$_firelink_old_appdir" != "/" ]; then
    case "$_firelink_old_appdir" in
      /*)
        case "$_candidate" in
          "$_firelink_old_appdir"|"$_firelink_old_appdir"/*) return 0 ;;
        esac
        ;;
    esac
  fi
  return 1
}
_firelink_strip_appdir_list() {
  local _var="$1"
  local _val="\${!_var-}"
  # The Linux loader accepts both separators. Other lists can contain a
  # literal semicolon. Never leave an empty search element in the result.
  local IFS=':'
  if [ "$_var" = LD_LIBRARY_PATH ]; then IFS=':;'; fi
  local _had_noglob=0
  case "$-" in *f*) _had_noglob=1 ;; esac
  set -f
  local _kept="" _entry
  for _entry in $_val; do
    [ -n "$_entry" ] || continue
    if _firelink_is_stale_appdir_path "$_entry"; then
      continue
    fi
    _kept="\${_kept:+$_kept:}$_entry"
  done
  [ "$_had_noglob" = 1 ] || set +f
  if [ -n "$_kept" ]; then
    export "$_var=$_kept"
  else
    unset "$_var"
  fi
}
for _firelink_var in \\
  GDK_PIXBUF_MODULE_FILE GDK_PIXBUF_MODULEDIR GTK_DATA_PREFIX \\
  GTK_EXE_PREFIX GTK_IM_MODULE_FILE GIO_MODULE_DIR GST_PLUGIN_SCANNER \\
  WEBKIT_EXEC_PATH WEBKIT_INJECTED_BUNDLE_PATH PYTHONHOME; do
  if _firelink_is_stale_appdir_path "\${!_firelink_var-}"; then
    unset "$_firelink_var"
  fi
done
for _firelink_var in \\
  LD_LIBRARY_PATH PATH XDG_DATA_DIRS XDG_CONFIG_DIRS GSETTINGS_SCHEMA_DIR \\
  GI_TYPELIB_PATH GIO_EXTRA_MODULES GTK_PATH GST_PLUGIN_PATH \\
  GST_PLUGIN_SYSTEM_PATH PERLLIB PYTHONPATH GCONV_PATH QT_PLUGIN_PATH; do
  _firelink_strip_appdir_list "$_firelink_var"
done
unset -f _firelink_is_stale_appdir_path _firelink_strip_appdir_list
unset _firelink_old_appdir _firelink_tmp _firelink_this_dir _firelink_var
export APPDIR="$this_dir"`;

function validateAppRunSanitizerPlacement(normalized) {
  const safeThisDirMatch = APPRUN_THIS_DIR_SAFE_LINE.exec(normalized);
  const rawThisDirMatch = APPRUN_THIS_DIR_RAW_LINE.exec(normalized);
  const thisDirMatch = safeThisDirMatch ?? rawThisDirMatch;
  if (!thisDirMatch) {
    throw new Error('AppRun is missing the expected this_dir assignment.');
  }
  const hookMatch = APPRUN_GTK_HOOK_LINE.exec(normalized);
  const execMatch = APPRUN_WRAPPED_EXEC_LINE.exec(normalized);
  if (!hookMatch || !execMatch) {
    throw new Error('AppRun does not match the supported linuxdeploy GTK launcher structure.');
  }
  if (hookMatch.index <= thisDirMatch.index) {
    throw new Error('AppRun sources linuxdeploy-plugin-gtk.sh before setting this_dir.');
  }
  if (execMatch.index <= hookMatch.index) {
    throw new Error('AppRun invokes AppRun.wrapped before sourcing linuxdeploy-plugin-gtk.sh.');
  }
  const blockIndex = normalized.indexOf(APPRUN_ENV_SANITIZER_BLOCK);
  const markerIndex = normalized.indexOf(APPRUN_ENV_SANITIZER_MARKER);
  const secondMarkerIndex = markerIndex >= 0
    ? normalized.indexOf(APPRUN_ENV_SANITIZER_MARKER, markerIndex + APPRUN_ENV_SANITIZER_MARKER.length)
    : -1;
  return {
    thisDirMatch,
    hasSafeThisDir: Boolean(safeThisDirMatch),
    hookMatch,
    markerIndex,
    secondMarkerIndex,
    blockIndex,
  };
}

/**
 * Injects the stale-APPDIR environment sanitizer into a linuxdeploy `AppRun`
 * script before it sources `linuxdeploy-plugin-gtk.sh` or executes
 * `AppRun.wrapped`. Also isolates `dirname`/`readlink` from any inherited
 * stale `LD_LIBRARY_PATH` or `PATH` (such as an unmounting v1.6.0/v1.6.1
 * AppImage FUSE mount). Idempotent when already patched with the current block.
 */
export function sanitizeAppRunScript(content) {
  const normalized = String(content).replace(/\r\n/g, '\n');
  const {
    thisDirMatch,
    hasSafeThisDir,
    hookMatch,
    markerIndex,
    secondMarkerIndex,
    blockIndex,
  } = validateAppRunSanitizerPlacement(normalized);
  if (markerIndex >= 0) {
    if (
      !hasSafeThisDir
      || blockIndex < 0
      || secondMarkerIndex >= 0
      || blockIndex <= thisDirMatch.index
      || blockIndex >= hookMatch.index
    ) {
      throw new Error('AppRun contains an unexpected or misplaced stale AppImage environment sanitizer.');
    }
    return normalized;
  }
  const before = normalized.slice(0, thisDirMatch.index);
  const after = normalized.slice(thisDirMatch.index + thisDirMatch[0].length);
  return `${before}${APPRUN_THIS_DIR_SAFE_LINE_TEXT}\n\n${APPRUN_ENV_SANITIZER_BLOCK}${after}`;
}

function readRegularAppRun(appDir) {
  const appRunPath = path.join(appDir, 'AppRun');
  const info = fs.lstatSync(appRunPath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`AppRun must be a regular file: ${appRunPath}`);
  }
  return { appRunPath, content: fs.readFileSync(appRunPath, 'utf8') };
}

export function injectAppDirAppRunSanitizer(appDir) {
  const { appRunPath, content } = readRegularAppRun(appDir);
  const updated = sanitizeAppRunScript(content);
  fs.writeFileSync(appRunPath, updated, 'utf8');
  return appRunPath;
}

export function verifyAppDirAppRunSanitizer(appDir) {
  const { appRunPath, content } = readRegularAppRun(appDir);
  const normalized = content.replace(/\r\n/g, '\n');
  const {
    thisDirMatch,
    hasSafeThisDir,
    hookMatch,
    secondMarkerIndex,
    blockIndex,
  } = validateAppRunSanitizerPlacement(normalized);
  if (
    !hasSafeThisDir
    || blockIndex < 0
    || secondMarkerIndex >= 0
    || blockIndex <= thisDirMatch.index
    || blockIndex >= hookMatch.index
  ) {
    throw new Error(`AppRun is missing a valid stale AppImage environment sanitizer: ${appRunPath}`);
  }
  return appRunPath;
}

const TARGET_ARCH = {
  'x86_64-unknown-linux-gnu': 'x86_64',
};

export function appImageArchForTarget(target) {
  const arch = TARGET_ARCH[target];
  if (!arch) {
    throw new Error(`Unsupported AppImage target: ${target}. Expected x86_64-unknown-linux-gnu.`);
  }
  return arch;
}

export function validateAppImageVersion(version) {
  const clean = String(version ?? '').trim();
  if (!clean || /[\r\n/\\]/.test(clean) || !/^[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(clean)) {
    throw new Error(`Invalid AppImage version: ${JSON.stringify(version)}`);
  }
  return clean;
}

export function canonicalAppImageFilename(version, arch = 'x86_64') {
  const clean = validateAppImageVersion(version);
  return `${APPIMAGE_NAME}-${clean}-${arch}.AppImage`;
}

export function appImageUpdateInformation({
  repository = APPIMAGE_REPOSITORY,
  channel = 'latest',
  arch = 'x86_64',
} = {}) {
  const parts = String(repository).split('/');
  const validSegment = /^[A-Za-z0-9._-]+$/;
  if (
    parts.length !== 2
    || !parts.every(part => validSegment.test(part) && part !== '.' && part !== '..')
  ) {
    throw new Error(`Invalid GitHub repository for AppImage update information: ${repository}`);
  }
  const [owner, repo] = parts;
  return `gh-releases-zsync|${owner}|${repo}|${channel}|${APPIMAGE_NAME}-*-${arch}.AppImage.zsync`;
}

export function buildAppImageDesktopEntries(version, {
  arch = 'x86_64',
  homepage = APPIMAGE_HOMEPAGE,
  updateUrl = APPIMAGE_HOMEPAGE,
  name = APPIMAGE_NAME,
} = {}) {
  const clean = validateAppImageVersion(version);
  return [
    ['X-AppImage-Homepage', homepage],
    ['X-AppImage-Name', name],
    ['X-AppImage-Version', clean],
    ['X-AppImage-Arch', arch],
    ['X-AppImage-UpdateURL', updateUrl],
  ];
}

/**
 * Inserts or updates key=value pairs inside the `[Desktop Entry]` group of a
 * freedesktop `.desktop` file without altering other groups (e.g. actions).
 */
export function upsertDesktopEntryKeys(content, entries) {
  const normalized = String(content).replace(/\r\n/g, '\n');
  const hadTrailingNewline = normalized.endsWith('\n');
  const lines = hadTrailingNewline ? normalized.slice(0, -1).split('\n') : normalized.split('\n');

  let sectionStart = -1;
  let sectionEnd = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (/^\[.+\]$/.test(trimmed)) {
      if (trimmed === '[Desktop Entry]') {
        if (sectionStart >= 0) {
          throw new Error('Desktop entry contains duplicate [Desktop Entry] groups.');
        }
        sectionStart = i;
      } else if (sectionStart >= 0 && sectionEnd === lines.length) {
        sectionEnd = i;
      }
    }
  }

  if (sectionStart < 0) {
    throw new Error('Desktop entry is missing a [Desktop Entry] header.');
  }

  const entryMap = new Map(entries);
  const replaced = new Set();
  const updatedSection = [];

  for (let i = sectionStart + 1; i < sectionEnd; i += 1) {
    const line = lines[i];
    const match = /^([A-Za-z0-9-]+)\s*=/.exec(line);
    if (match && entryMap.has(match[1])) {
      const key = match[1];
      if (!replaced.has(key)) {
        updatedSection.push(`${key}=${entryMap.get(key)}`);
        replaced.add(key);
      }
      continue;
    }
    updatedSection.push(line);
  }

  // Insert missing keys before any trailing blank lines in the section so
  // spacing between `[Desktop Entry]` and subsequent `[Desktop Action ...]`
  // groups stays clean.
  let insertAt = updatedSection.length;
  while (insertAt > 0 && updatedSection[insertAt - 1].trim() === '') {
    insertAt -= 1;
  }
  const additions = [];
  for (const [key, value] of entries) {
    if (!replaced.has(key)) {
      additions.push(`${key}=${value}`);
    }
  }
  updatedSection.splice(insertAt, 0, ...additions);

  const output = [
    ...lines.slice(0, sectionStart + 1),
    ...updatedSection,
    ...lines.slice(sectionEnd),
  ].join('\n');

  return `${output}\n`;
}

export function readDesktopEntryKeys(content) {
  const lines = String(content).replace(/\r\n/g, '\n').split('\n');
  let inDesktopEntry = false;
  let foundDesktopEntry = false;
  const result = new Map();
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      if (trimmed === '[Desktop Entry]') {
        if (foundDesktopEntry) {
          throw new Error('Desktop entry contains duplicate [Desktop Entry] groups.');
        }
        foundDesktopEntry = true;
        inDesktopEntry = true;
      } else if (inDesktopEntry) {
        inDesktopEntry = false;
      }
      continue;
    }
    if (!inDesktopEntry || trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    const separator = line.indexOf('=');
    if (separator <= 0) {
      throw new Error(`Desktop entry contains malformed line in [Desktop Entry]: ${JSON.stringify(line)}`);
    }
    const key = line.slice(0, separator).trim();
    if (result.has(key)) {
      throw new Error(`Desktop entry contains duplicate key ${JSON.stringify(key)} in [Desktop Entry].`);
    }
    result.set(key, line.slice(separator + 1));
  }
  if (!foundDesktopEntry) {
    throw new Error('Desktop entry is missing a [Desktop Entry] header.');
  }
  return result;
}

function collectAppDirDesktopFiles(appDir) {
  const realRoot = fs.realpathSync(appDir);
  const candidates = [];

  for (const entry of fs.readdirSync(appDir)) {
    if (entry.endsWith('.desktop')) {
      candidates.push(path.join(appDir, entry));
    }
  }
  if (candidates.length === 0) {
    throw new Error(`No top-level .desktop file found in ${appDir}.`);
  }

  const applicationsDir = path.join(appDir, 'usr', 'share', 'applications');
  if (fs.existsSync(applicationsDir) && fs.statSync(applicationsDir).isDirectory()) {
    for (const entry of fs.readdirSync(applicationsDir)) {
      if (entry.endsWith('.desktop')) {
        candidates.push(path.join(applicationsDir, entry));
      }
    }
  }

  const uniqueRealPaths = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const resolved = fs.realpathSync(candidate);
    const relative = path.relative(realRoot, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`Desktop entry escapes AppDir: ${candidate} -> ${resolved}`);
    }
    if (!fs.statSync(resolved).isFile()) {
      throw new Error(`Desktop entry is not a regular file: ${candidate}`);
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      uniqueRealPaths.push(resolved);
    }
  }

  return uniqueRealPaths;
}

export function injectAppDirDesktopMetadata(appDir, version, options = {}) {
  const entries = buildAppImageDesktopEntries(version, options);
  const files = collectAppDirDesktopFiles(appDir);
  for (const file of files) {
    const original = fs.readFileSync(file, 'utf8');
    const updated = upsertDesktopEntryKeys(original, entries);
    fs.writeFileSync(file, updated, 'utf8');
  }
  return files;
}

export function verifyAppDirDesktopMetadata(appDir, version, options = {}) {
  const { categories = LINUX_DESKTOP_CATEGORIES, ...entryOptions } = options;
  if (
    typeof categories !== 'string'
    || !categories.trim()
    || !categories.endsWith(';')
    || /[\r\n]/.test(categories)
  ) {
    throw new Error(`Invalid expected desktop categories: ${JSON.stringify(categories)}`);
  }
  const expected = [
    ...buildAppImageDesktopEntries(version, entryOptions),
    ['Categories', categories],
  ];
  const realRoot = fs.realpathSync(appDir);
  const files = collectAppDirDesktopFiles(appDir);
  for (const file of files) {
    const keys = readDesktopEntryKeys(fs.readFileSync(file, 'utf8'));
    for (const [key, value] of expected) {
      if (keys.get(key) !== value) {
        throw new Error(
          `Desktop entry ${path.relative(realRoot, file)} has ${key}=${JSON.stringify(keys.get(key))}; expected ${JSON.stringify(value)}.`,
        );
      }
    }
  }
  return files;
}

/**
 * Parses only the UTF-8 header block of a `.zsync` control file (everything
 * before the first blank line). The binary block checksums follow that marker.
 */
export function parseZsyncHeader(buffer) {
  return parseZsyncControl(buffer).headers;
}

function parseZsyncControl(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('zsync file is empty.');
  }

  const lfEnd = buffer.indexOf(Buffer.from('\n\n'));
  const crlfEnd = buffer.indexOf(Buffer.from('\r\n\r\n'));
  const headerEnd = lfEnd >= 0 && crlfEnd >= 0
    ? Math.min(lfEnd, crlfEnd)
    : Math.max(lfEnd, crlfEnd);
  if (headerEnd <= 0) {
    throw new Error('zsync file is missing its header terminator.');
  }

  let headerText;
  try {
    headerText = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, headerEnd));
  } catch {
    throw new Error('Invalid UTF-8 in zsync header.');
  }
  const seen = new Set();
  const headers = new Map();
  for (const rawLine of headerText.split(/\r?\n/)) {
    const colon = rawLine.indexOf(':');
    if (colon <= 0) {
      throw new Error(`Malformed zsync header line: ${rawLine}`);
    }
    const key = rawLine.slice(0, colon).trim();
    const value = rawLine.slice(colon + 1).trim();
    if (seen.has(key.toLowerCase())) {
      throw new Error(`Duplicate zsync header field: ${key}`);
    }
    seen.add(key.toLowerCase());
    headers.set(key, value);
  }
  const dataStart = headerEnd + (headerEnd === crlfEnd ? 4 : 2);
  return { headers, checksumBytes: buffer.length - dataStart };
}

export function sha1File(filePath) {
  const hash = crypto.createHash('sha1');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function verifyZsyncFile(zsyncPath, appImagePath, { expectedFilename } = {}) {
  if (!fs.existsSync(zsyncPath) || !fs.statSync(zsyncPath).isFile()) {
    throw new Error(`Expected zsync file does not exist: ${zsyncPath}`);
  }
  if (!fs.existsSync(appImagePath) || !fs.statSync(appImagePath).isFile()) {
    throw new Error(`Expected AppImage file does not exist: ${appImagePath}`);
  }

  const { headers, checksumBytes } = parseZsyncControl(fs.readFileSync(zsyncPath));
  const filename = expectedFilename ?? path.basename(appImagePath);
  const actualSize = fs.statSync(appImagePath).size;

  if (!headers.get('zsync')) {
    throw new Error(`zsync file ${zsyncPath} is missing the zsync version header.`);
  }
  if (headers.get('Filename') !== filename) {
    throw new Error(
      `zsync Filename mismatch: expected ${JSON.stringify(filename)}, got ${JSON.stringify(headers.get('Filename'))}.`,
    );
  }
  if (headers.get('URL') !== filename) {
    throw new Error(
      `zsync URL mismatch: expected ${JSON.stringify(filename)}, got ${JSON.stringify(headers.get('URL'))}.`,
    );
  }
  if (!actualSize || headers.get('Length') !== String(actualSize)) {
    throw new Error(
      `zsync Length mismatch: expected ${actualSize}, got ${JSON.stringify(headers.get('Length'))}.`,
    );
  }
  // zsyncmake emits one rolling + strong checksum pair per block, including
  // the final partial block. The first Hash-Lengths field is a match count.
  const blockSize = Number(headers.get('Blocksize'));
  if (String(blockSize) !== headers.get('Blocksize') || !Number.isInteger(blockSize)
      || blockSize <= 0 || blockSize > 0x7fffffff || (blockSize & (blockSize - 1)) !== 0) {
    throw new Error('Invalid zsync Blocksize.');
  }
  const lengths = /^[12],([1-4]),([3-9]|1[0-6])$/.exec(headers.get('Hash-Lengths'));
  if (!lengths) throw new Error('Invalid zsync Hash-Lengths.');
  const expectedBytes = Math.ceil(actualSize / blockSize) * (Number(lengths[1]) + Number(lengths[2]));
  if (checksumBytes !== expectedBytes) {
    throw new Error(`zsync block checksum size mismatch: expected ${expectedBytes}, got ${checksumBytes}.`);
  }
  const actualSha1 = sha1File(appImagePath);
  if (headers.get('SHA-1') !== actualSha1) {
    throw new Error(
      `zsync SHA-1 mismatch: expected ${actualSha1}, got ${JSON.stringify(headers.get('SHA-1'))}.`,
    );
  }

  return headers;
}
