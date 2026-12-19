import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const APPIMAGE_REPOSITORY = 'nimbold/Firelink';
export const APPIMAGE_HOMEPAGE = `https://github.com/${APPIMAGE_REPOSITORY}`;
export const APPIMAGE_NAME = 'Firelink';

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
        sectionStart = i;
      } else if (sectionStart >= 0) {
        sectionEnd = i;
        break;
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
  const result = new Map();
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      if (trimmed === '[Desktop Entry]') {
        inDesktopEntry = true;
      } else if (inDesktopEntry) {
        break;
      }
      continue;
    }
    if (!inDesktopEntry || trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    const separator = line.indexOf('=');
    if (separator > 0) {
      result.set(line.slice(0, separator).trim(), line.slice(separator + 1));
    }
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
  const expected = buildAppImageDesktopEntries(version, options);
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

  const headerText = buffer.subarray(0, headerEnd).toString('utf8');
  const headers = new Map();
  for (const rawLine of headerText.split(/\r?\n/)) {
    const colon = rawLine.indexOf(':');
    if (colon <= 0) {
      throw new Error(`Malformed zsync header line: ${rawLine}`);
    }
    const key = rawLine.slice(0, colon).trim();
    const value = rawLine.slice(colon + 1).trim();
    if (headers.has(key)) {
      throw new Error(`Duplicate zsync header field: ${key}`);
    }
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
