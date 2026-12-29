#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LINUX_DESKTOP_CATEGORIES, readDesktopEntryKeys } from './appimage-metadata.js';
import { collectRegularFiles, sha256 } from './engine-payload-integrity.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const __filename = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(__dirname, '..');

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function fail(message) {
  console.error(`[FAIL] ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, ...options.env },
    stdio: options.stdio ?? 'inherit',
    encoding: options.stdio === 'pipe' ? 'utf8' : undefined,
  });

  if (result.error) {
    fail(`Failed to run ${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    if (options.stdio === 'pipe') {
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
    }
    fail(`${command} exited with status ${result.status}`);
  }
  return result;
}

function findSingle(directory, extension, label) {
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
    fail(`${label} directory does not exist: ${directory}`);
  }

  const matches = fs.readdirSync(directory)
    .filter(name => name.endsWith(extension))
    .map(name => path.join(directory, name));
  if (matches.length !== 1) {
    fail(`Expected exactly one ${label}, found ${matches.length} in ${directory}`);
  }
  return matches[0];
}

function assertPackageListing(packageFile, packageType, expectedPath) {
  const result = packageType === 'deb'
    ? run('dpkg-deb', ['--contents', packageFile], { stdio: 'pipe' })
    : run('rpm', ['-qpl', packageFile], { stdio: 'pipe' });
  const listing = result.stdout ?? '';
  assertSafePackageListing(listing, packageType);
  if (!listing.includes(expectedPath)) {
    fail(`${packageType} package is missing ${expectedPath}`);
  }
  if (!/usr\/share\/applications\/[^/]+\.desktop/.test(listing)) {
    fail(`${packageType} package is missing its desktop entry`);
  }
}

function assertPackageRecommendations(packageFile, packageType) {
  const result = packageType === 'deb'
    ? run('dpkg-deb', ['--field', packageFile, 'Recommends'], { stdio: 'pipe' })
    : run('rpm', ['-qp', '--recommends', packageFile], { stdio: 'pipe' });
  const recommendations = result.stdout ?? '';
  const dependencyNames = packageType === 'deb'
    ? recommendations
      .split(/[,|]/)
      .map(value => value.trim().split(/\s+/, 1)[0]?.split(':', 1)[0])
    : recommendations
      .split('\n')
      .map(value => value.trim().split(/\s+/, 1)[0]);
  for (const dependency of ['desktop-file-utils', 'xdg-utils']) {
    if (!dependencyNames.includes(dependency)) {
      fail(`${packageType} package is missing its ${dependency} recommendation`);
    }
  }
}

export function parseDebianPackagePath(line) {
  const match = line.match(/^\S+\s+\S+\s+\S+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.*)$/);
  if (!match) {
    throw new Error(`Could not parse a Debian package path: ${line}`);
  }
  return match[1].replace(/^\.\//, '');
}

export function isSafePackagePath(packagePath) {
  if (packagePath === '') {
    return true;
  }

  const parts = packagePath.split('/');
  return !parts.includes('..') && (parts[0] === 'usr' || packagePath === 'usr');
}

function assertSafePackageListing(listing, packageType) {
  const lines = listing.split('\n').filter(Boolean);
  const paths = packageType === 'deb'
    ? lines.map(line => {
      try {
        return parseDebianPackagePath(line);
      } catch (error) {
        fail(error.message);
      }
    })
    : lines.map(line => line.replace(/^\/+/, ''));

  for (const packagePath of paths) {
    if (!isSafePackagePath(packagePath)) {
      fail(`${packageType} package contains an unsafe path: ${packagePath}`);
    }
  }
}

function extractDeb(packageFile, destination) {
  fs.mkdirSync(destination, { recursive: true });
  run('dpkg-deb', ['--extract', packageFile, destination]);
}

function extractRpm(packageFile, destination) {
  fs.mkdirSync(destination, { recursive: true });
  run('bsdtar', [
    '--extract',
    '--file', packageFile,
    '--directory', destination,
    '--no-same-owner',
    '--no-same-permissions',
  ]);
}

function readPayloadManifest(root, label) {
  const manifestPath = path.join(root, 'payload-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    fail(`${label} payload manifest is missing`);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    fail(`${label} payload manifest is invalid: ${error.message}`);
  }
  return manifest;
}

function findPayloadRoot(root, target, label) {
  const expectedBinary = `yt-dlp-${target}`;
  const matches = [];
  const walk = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const candidate = path.join(directory, entry.name);
      if (!entry.isDirectory()) continue;
      if (fs.existsSync(path.join(candidate, expectedBinary)) && fs.existsSync(path.join(candidate, 'payload-manifest.json'))) {
        matches.push(candidate);
      }
      walk(candidate);
    }
  };
  walk(root);
  if (matches.length !== 1) {
    fail(`Expected exactly one ${label} engine payload root, found ${matches.length}`);
  }
  return matches[0];
}

function assertPayloadMatchesSource(sourceRoot, packagedRoot, target, label) {
  const sourceManifest = readPayloadManifest(sourceRoot, 'Provisioned engine');
  if (sourceManifest.target !== target) {
    fail(`Provisioned engine payload target mismatch: expected ${target}, got ${sourceManifest.target}`);
  }

  const packagedManifest = readPayloadManifest(packagedRoot, label);
  if (packagedManifest.target !== target) {
    fail(`${label} payload target mismatch: expected ${target}, got ${packagedManifest.target}`);
  }

  const expectedFiles = Object.keys(sourceManifest.files || {}).sort();
  const packagedFiles = collectRegularFiles(packagedRoot, { ignoredNames: ['payload-manifest.json'] })
    .map(file => path.relative(packagedRoot, file).split(path.sep).join('/'))
    .sort();
  if (JSON.stringify(packagedFiles) !== JSON.stringify(expectedFiles)) {
    fail(`${label} payload files differ from the provisioned engine manifest`);
  }

  for (const relative of expectedFiles) {
    const packagedFile = path.join(packagedRoot, relative);
    if (sha256(packagedFile) !== sourceManifest.files[relative]) {
      fail(`${label} payload checksum mismatch: ${relative}`);
    }
  }
}

function findExecutable(root) {
  const candidates = [
    path.join(root, 'usr', 'bin', 'firelink'),
    path.join(root, 'usr', 'bin', 'Firelink'),
  ];
  const executable = candidates.find(candidate => {
    if (!fs.existsSync(candidate)) return false;
    const stat = fs.lstatSync(candidate);
    return stat.isFile() && !stat.isSymbolicLink();
  });
  if (!executable) {
    fail(`Packaged Firelink executable was not found under ${root}`);
  }
  return executable;
}

const REQUIRED_DESKTOP_MIME_TYPES = [
  'application/x-bittorrent',
  'application/x-nzb',
  'x-scheme-handler/firelink',
  'x-scheme-handler/magnet',
];

export function findPackageDesktopEntry(root, label = 'Linux package') {
  const applicationsDir = path.join(root, 'usr', 'share', 'applications');
  if (!fs.existsSync(applicationsDir) || !fs.statSync(applicationsDir).isDirectory()) {
    throw new Error(`${label} is missing usr/share/applications`);
  }
  const desktopEntries = fs.readdirSync(applicationsDir).filter(name => name.endsWith('.desktop'));
  if (desktopEntries.length !== 1 || desktopEntries[0] !== 'Firelink.desktop') {
    throw new Error(
      `${label} expected only usr/share/applications/Firelink.desktop, found: ${desktopEntries.join(', ') || '(none)'}`
    );
  }
  return path.join(applicationsDir, 'Firelink.desktop');
}

export function verifyDesktopEntryFile(desktopPath, label = 'Linux package') {
  let stat;
  try {
    stat = fs.lstatSync(desktopPath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`${label} is missing its desktop entry: ${desktopPath}`);
    }
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} desktop entry must be a regular file: ${desktopPath}`);
  }

  const keys = readDesktopEntryKeys(fs.readFileSync(desktopPath, 'utf8'));
  if (keys.get('Type') !== 'Application') {
    throw new Error(`${label} desktop entry has Type=${JSON.stringify(keys.get('Type'))}; expected "Application"`);
  }
  if (keys.get('Name') !== 'Firelink') {
    throw new Error(`${label} desktop entry has Name=${JSON.stringify(keys.get('Name'))}; expected "Firelink"`);
  }
  if (keys.get('Icon') !== 'firelink') {
    throw new Error(`${label} desktop entry has Icon=${JSON.stringify(keys.get('Icon'))}; expected "firelink"`);
  }
  if (keys.get('StartupWMClass') !== 'firelink') {
    throw new Error(
      `${label} desktop entry has StartupWMClass=${JSON.stringify(keys.get('StartupWMClass'))}; expected "firelink"`
    );
  }
  if (keys.get('Terminal') !== 'false') {
    throw new Error(`${label} desktop entry has Terminal=${JSON.stringify(keys.get('Terminal'))}; expected "false"`);
  }
  if (!(keys.get('Comment') ?? '').trim()) {
    throw new Error(`${label} desktop entry is missing a non-empty Comment`);
  }
  if (keys.get('Categories') !== LINUX_DESKTOP_CATEGORIES) {
    throw new Error(
      `${label} desktop entry has Categories=${JSON.stringify(keys.get('Categories'))}; expected ${JSON.stringify(LINUX_DESKTOP_CATEGORIES)}`
    );
  }
  const execLine = keys.get('Exec') ?? '';
  const execTokens = execLine.trim().split(/\s+/).filter(Boolean);
  if (
    (execTokens[0] !== 'firelink' && execTokens[0] !== '"firelink"')
    || !execTokens.includes('%U')
  ) {
    throw new Error(
      `${label} desktop entry Exec=${JSON.stringify(execLine)} must invoke firelink with %U for deep links and files`
    );
  }
  const rawMimeType = keys.get('MimeType') ?? '';
  if (!rawMimeType.endsWith(';')) {
    throw new Error(
      `${label} desktop entry MimeType=${JSON.stringify(rawMimeType)} must end with a trailing semicolon`
    );
  }
  const mimeTypes = rawMimeType.slice(0, -1).split(';');
  if (mimeTypes.some(value => value === '' || value.trim() !== value)) {
    throw new Error(
      `${label} desktop entry MimeType=${JSON.stringify(rawMimeType)} contains an empty or malformed entry`
    );
  }
  for (const requiredMime of REQUIRED_DESKTOP_MIME_TYPES) {
    if (!mimeTypes.includes(requiredMime)) {
      throw new Error(`${label} desktop entry MimeType is missing ${requiredMime}`);
    }
  }
  return keys;
}

function verifyExtractedPackage(packageType, packageFile, target, root) {
  let desktopFile;
  try {
    desktopFile = findPackageDesktopEntry(root, packageType);
    verifyDesktopEntryFile(desktopFile, packageType);
  } catch (error) {
    fail(error.message);
  }
  run('desktop-file-validate', [desktopFile]);

  const sourceRoot = path.join(repoRoot, 'src-tauri', 'provisioned-engines', target);
  const packagedRoot = findPayloadRoot(root, target, packageType);
  assertPayloadMatchesSource(sourceRoot, packagedRoot, target, packageType);
  run(process.execPath, [
    path.join(repoRoot, 'scripts', 'verify-binaries.js'),
    '--search-root',
    root,
    '--target',
    target,
  ]);

  const executable = findExecutable(root);
  run('xvfb-run', [
    '-a',
    '-s', '-screen 0 1280x800x24',
    'dbus-run-session', '--', 'bash',
    path.join(repoRoot, 'scripts', 'smoke-linux-rendering.sh'),
    executable,
  ], { env: { APPDIR: root } });
}

function main() {
  const target = argValue('--target');
  if (!target) fail('Pass --target <Rust target triple>.');
  if (os.platform() !== 'linux') fail('Linux package verification must run on Linux.');

  const bundleRoot = path.join(repoRoot, 'src-tauri', 'target', target, 'release', 'bundle');
  const deb = findSingle(path.join(bundleRoot, 'deb'), '.deb', 'Debian package');
  const rpm = findSingle(path.join(bundleRoot, 'rpm'), '.rpm', 'RPM package');
  const extractionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-linux-packages-'));
  const debRoot = path.join(extractionRoot, 'deb');
  const rpmRoot = path.join(extractionRoot, 'rpm');

  try {
    assertPackageListing(deb, 'deb', 'usr/share/metainfo/com.nimbold.firelink.metainfo.xml');
    assertPackageRecommendations(deb, 'deb');
    extractDeb(deb, debRoot);
    verifyExtractedPackage('deb', deb, target, debRoot);

    assertPackageListing(rpm, 'rpm', 'usr/share/metainfo/com.nimbold.firelink.metainfo.xml');
    assertPackageRecommendations(rpm, 'rpm');
    extractRpm(rpm, rpmRoot);
    verifyExtractedPackage('rpm', rpm, target, rpmRoot);
    console.log('Linux .deb and .rpm payload and launch verification passed.');
  } finally {
    fs.rmSync(extractionRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
