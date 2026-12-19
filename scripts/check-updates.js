#!/usr/bin/env node
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const userAgent = 'firelink-update-check';
const fetchRetryDelaysMs = [250, 1_000];
const fetchTimeoutMs = 30_000;
const cargoOutputLimit = 64 * 1024 * 1024;
const retryableHttpStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);

function httpResponseError(response, url) {
  const status = [response.status, response.statusText].filter(Boolean).join(' ');
  return new Error(`${status}: ${url}`);
}

function parseJsonFile(file) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, file), 'utf8'));
}

function normalizeVersion(value) {
  return String(value || '')
    .replace(/^v/, '')
    .replace(/^release-/, '');
}

function compareVersions(left, right) {
  const a = normalizeVersion(left).split(/[.-]/).map(part => (/^\d+$/.test(part) ? Number(part) : part));
  const b = normalizeVersion(right).split(/[.-]/).map(part => (/^\d+$/.test(part) ? Number(part) : part));
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const av = a[index] ?? 0;
    const bv = b[index] ?? 0;
    if (av === bv) continue;
    if (typeof av === 'number' && typeof bv === 'number') return av > bv ? 1 : -1;
    return String(av).localeCompare(String(bv));
  }
  return 0;
}

function parseSha256Digest(value) {
  if (typeof value !== 'string') return undefined;
  const match = /^sha256:([0-9a-f]{64})$/i.exec(value);
  return match?.[1].toLowerCase();
}

function releaseAssetHashes(release) {
  return Object.fromEntries(
    (Array.isArray(release?.assets) ? release.assets : [])
      .map(asset => {
        const digest = parseSha256Digest(asset?.digest);
        return digest && typeof asset.browser_download_url === 'string'
          ? [asset.browser_download_url, digest]
          : undefined;
      })
      .filter(Boolean),
  );
}

const targetGithubAssets = {
  'yt-dlp': {
    'aarch64-apple-darwin': {
      repository: 'yt-dlp/yt-dlp',
      name: 'yt-dlp_macos.zip',
    },
    'x86_64-pc-windows-msvc': {
      repository: 'yt-dlp/yt-dlp',
      name: 'yt-dlp_win.zip',
    },
    'x86_64-unknown-linux-gnu': {
      repository: 'yt-dlp/yt-dlp',
      name: 'yt-dlp_linux.zip',
    },
  },
  quickjs: {
    'x86_64-pc-windows-msvc': {
      repository: 'quickjs-ng/quickjs',
      name: 'qjs-windows-x86_64.exe',
    },
    'x86_64-unknown-linux-gnu': {
      repository: 'quickjs-ng/quickjs',
      name: 'qjs-linux-x86_64',
    },
  },
};

function isCanonicalGithubReleaseAsset(release, asset, repository) {
  if (
    typeof release?.tag_name !== 'string'
    || typeof asset?.name !== 'string'
    || typeof asset?.browser_download_url !== 'string'
  ) {
    return false;
  }

  return asset.browser_download_url ===
    `https://github.com/${repository}/releases/download/${release.tag_name}/${asset.name}`;
}

function releaseTargetAsset(release, { repository, name }) {
  if (!Array.isArray(release?.assets)) return undefined;
  const matches = release.assets.filter(asset => asset?.name === name);
  if (matches.length !== 1 || !isCanonicalGithubReleaseAsset(release, matches[0], repository)) {
    return undefined;
  }

  return {
    url: matches[0].browser_download_url,
    sha256: parseSha256Digest(matches[0].digest),
    digestProvided: matches[0].digest != null,
    size: matches[0].size,
  };
}

function providerAssetHashes({ ytDlp, quickjs, aria2 }) {
  const hashesByTargetEngine = {};
  const urlsByTargetEngine = {};
  for (const [engine, release] of [['yt-dlp', ytDlp], ['quickjs', quickjs]]) {
    for (const [target, identity] of Object.entries(targetGithubAssets[engine])) {
      const asset = releaseTargetAsset(release, identity);
      if (!asset) continue;
      const key = `${target}:${engine}`;
      urlsByTargetEngine[key] = asset.url;
      if (asset.sha256) hashesByTargetEngine[key] = asset.sha256;
    }
  }

  return {
    hashesByTargetEngine,
    urlsByTargetEngine,
    hashesByUrl: releaseAssetHashes(aria2),
  };
}

// Source builds must compare the upstream archive, never a release executable.
// Older GitHub releases and codeload archives have no published asset digest.
async function fetchArchive(url, options) {
  // Only GitHub release assets need a signed CDN redirect. Keep the original
  // timeout across both requests and never include the signed URL in errors.
  const response = await fetch(url, { ...options, redirect: 'manual' });
  if (response.status !== 302 || new URL(url).origin !== 'https://github.com') return response;
  await response.body?.cancel();
  const location = URL.parse(response.headers.get('location'));
  if (location?.origin !== 'https://release-assets.githubusercontent.com'
      || location.username || location.password) {
    throw new Error('Unexpected source archive redirect');
  }
  return fetch(location.href, { ...options, redirect: 'error' });
}

async function archiveSha256(url, expectedSize) {
  const maxBytes = 32 * 1024 * 1024;
  if (expectedSize !== undefined &&
      (!Number.isSafeInteger(expectedSize) || expectedSize < 1 || expectedSize > maxBytes)) {
    throw new Error('Invalid source archive size');
  }
  return fetchWithContext(url, async response => {
    const hash = createHash('sha256');
    let bytes = 0;
    if (response.status !== 200 || response.headers.has('content-range')) {
      await response.body?.cancel();
      throw new Error('Expected a complete source archive');
    }
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > (expectedSize ?? maxBytes)) throw new Error('Source archive exceeds expected size');
      hash.update(chunk);
    }
    if (!bytes || (expectedSize !== undefined && bytes !== expectedSize)) {
      throw new Error('Source archive size mismatch');
    }
    return hash.digest('hex');
  }, fetchArchive);
}

async function quickjsSource(release) {
  const tag = release.tag_name;
  if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('Invalid QuickJS release tag');
  const ref = await fetchJson(`https://api.github.com/repos/quickjs-ng/quickjs/git/ref/tags/${tag}`);
  if (ref?.ref !== `refs/tags/${tag}` || ref.object?.type !== 'commit'
      || typeof ref.object.sha !== 'string' || !/^[a-f0-9]{40}$/.test(ref.object.sha)) {
    throw new Error('QuickJS tag does not identify a source commit');
  }
  const url = `https://codeload.github.com/quickjs-ng/quickjs/tar.gz/${ref.object.sha}`;
  return { url, sha256: await archiveSha256(url) };
}

async function aria2Source(release) {
  if (typeof release.tag_name !== 'string') throw new Error('Invalid aria2 release tag');
  const version = /^release-(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1];
  if (!version) throw new Error('Invalid aria2 release tag');
  const name = `aria2-${version}.tar.xz`;
  const asset = releaseTargetAsset(release, { repository: 'aria2/aria2', name });
  if (!asset) throw new Error('Missing or ambiguous aria2 source archive');
  if (asset.digestProvided && !asset.sha256) {
    throw new Error('Invalid aria2 source digest');
  }
  if (!asset.sha256 && asset.size === undefined) throw new Error('Missing aria2 source size');
  return { url: asset.url, sha256: asset.sha256 ?? await archiveSha256(asset.url, asset.size) };
}

function npmExecutable(platform = process.platform) {
  return platform === 'win32' ? 'npm.cmd' : 'npm';
}

function npmOutdated(cwd, {
  platform = process.platform,
  runFile = execFileSync,
  runShell = execSync,
} = {}) {
  if (!fs.existsSync(path.join(cwd, 'package.json'))) {
    throw new Error(`npm workspace is missing package.json: ${cwd}`);
  }
  const args = ['outdated', '--all', '--json'];
  const options = {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  let output;
  let nonzero = false;
  try {
    if (platform === 'win32') {
      // npm.cmd is a command shim, not a native executable. Keep the command
      // fixed here (no user-controlled arguments) and let cmd.exe run it.
      output = runShell(`${npmExecutable(platform)} ${args.join(' ')}`, options);
    } else {
      output = runFile(npmExecutable(platform), args, options);
    }
  } catch (error) {
    if (error.status !== 1) {
      const details = error.stderr?.toString().trim();
      throw new Error(details || `npm outdated failed in ${cwd}`);
    }
    // npm uses exit 1 for available updates as well as operational errors.
    nonzero = true;
    output = error.stdout;
  }
  const result = JSON.parse(output?.toString().trim() || 'null');
  if (!result || typeof result !== 'object' || Array.isArray(result)
      || (nonzero && !Object.keys(result).length) || result.error?.code) {
    throw new Error(`npm outdated returned no valid package report in ${cwd}`);
  }
  return result;
}

async function fetchJson(url) {
  return fetchWithContext(url, response => response.json());
}

async function fetchText(url) {
  return fetchWithContext(url, response => response.text());
}

async function fetchWithContext(url, readResponse, request = fetch) {
  let lastError;
  for (let attempt = 0; attempt <= fetchRetryDelaysMs.length; attempt += 1) {
    let response;
    try {
      response = await request(url, {
        headers: { 'User-Agent': userAgent },
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });
    } catch (error) {
      lastError = error;
      if (attempt === fetchRetryDelaysMs.length) break;
      await new Promise(resolve => setTimeout(resolve, fetchRetryDelaysMs[attempt]));
      continue;
    }

    if (!response.ok) {
      const error = httpResponseError(response, url);
      if (!retryableHttpStatuses.has(response.status) || attempt === fetchRetryDelaysMs.length) {
        await response.body?.cancel();
        throw error;
      }
      await response.body?.cancel();
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, fetchRetryDelaysMs[attempt]));
      continue;
    }

    try {
      return await readResponse(response);
    } catch (error) {
      lastError = error;
      if (attempt === fetchRetryDelaysMs.length) break;
      await new Promise(resolve => setTimeout(resolve, fetchRetryDelaysMs[attempt]));
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`fetch failed for ${url}: ${detail}`, { cause: lastError });
}

async function githubLatest(repo) {
  const release = await fetchJson(`https://api.github.com/repos/${repo}/releases/latest`);
  if (!release || Array.isArray(release) || typeof release.tag_name !== 'string' || !release.tag_name.trim()) {
    throw new Error(`GitHub latest release response for ${repo} has no usable tag_name`);
  }
  return release;
}

async function latestFfmpegStable() {
  const html = await fetchText('https://ffmpeg.org/releases/');
  const versions = [...html.matchAll(/ffmpeg-(\d+\.\d+(?:\.\d+)?)\.tar\.xz/g)].map(match => match[1]);
  const latest = [...new Set(versions)].sort(compareVersions).at(-1);
  if (!latest) throw new Error('FFmpeg release page contained no usable stable release version');
  return latest;
}

async function latestMartinRiedlMacArm64Release() {
  const html = await fetchText('https://ffmpeg.martin-riedl.de/');
  const releaseSection = html.split('Download Release Build')[1] || '';
  const card = releaseSection.match(/<h3>macOS \(Apple Silicon\/arm64\)<\/h3>[\s\S]*?<\/div>/)?.[0] || '';
  const version =
    card.match(/<b>Release:\s*<\/b>\s*([0-9.]+)/)?.[1] ||
    card.match(/Release:\s*([0-9.]+)/)?.[1];
  const relativeUrl = card.match(/href="([^"]+\/ffmpeg\.zip)"/)?.[1];
  if (!version || !relativeUrl) return undefined;
  const url = new URL(relativeUrl, 'https://ffmpeg.martin-riedl.de').href;
  const checksum = await fetchText(`${url}.sha256`);
  const sha256 = checksum.match(/\b([0-9a-f]{64})\b/i)?.[1]?.toLowerCase();
  return sha256 ? { version, url, sha256 } : undefined;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function latestBtbnFfmpegStableBuild(stableVersion) {
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(stableVersion)) {
    throw new Error(`unsupported FFmpeg stable version: ${stableVersion}`);
  }
  const stableSeries = stableVersion.split('.').slice(0, 2).join('.');
  const versionPattern = escapeRegExp(stableVersion);
  const seriesPattern = escapeRegExp(stableSeries);
  const assetPattern = new RegExp(
    `^ffmpeg-n(${versionPattern}(?:-\\d+-g[0-9a-f]+)?)-(win64|linux64)-gpl-${seriesPattern}\\.(?:zip|tar\\.xz)$`
  );
  const releases = await fetchJson('https://api.github.com/repos/FFmpeg-Builds/FFmpeg-Builds/releases?per_page=10');
  if (!Array.isArray(releases)) throw new Error('BtbN releases response is not an array');
  const candidates = [];
  for (const release of releases) {
    if (release.tag_name === 'latest') continue;
    const assets = (Array.isArray(release.assets) ? release.assets : [])
      .map(asset => {
        const match = typeof asset?.name === 'string' ? asset.name.match(assetPattern) : undefined;
        if (!match) return undefined;
        return {
          target: match[2] === 'win64' ? 'windows' : 'linux',
          version: match[1],
          url: asset.browser_download_url,
          sha256: parseSha256Digest(asset.digest),
          canonical: isCanonicalGithubReleaseAsset(release, asset, 'FFmpeg-Builds/FFmpeg-Builds'),
        };
      })
      .filter(Boolean);
    if (assets.length === 0) continue;

    const publishedAt = Date.parse(release.published_at);
    if (!Number.isFinite(publishedAt)) return undefined;
    candidates.push({ assets, publishedAt });
  }

  // The release-list endpoint does not define an ordering contract. Select by
  // publication time, then fail closed if the newest matching autobuild is
  // incomplete or unverifiable instead of falling back to an older build.
  candidates.sort((left, right) => right.publishedAt - left.publishedAt);
  if (
    candidates.length > 1 &&
    candidates[0].publishedAt === candidates[1].publishedAt
  ) {
    return undefined;
  }
  const assets = candidates[0]?.assets;
  if (!assets) return undefined;

  const unique = [...new Set(assets.map(asset => asset.version))];
  const byTarget = Object.fromEntries(
    ['windows', 'linux'].map(target => [
      target,
      assets.filter(asset => asset.target === target),
    ]),
  );
  if (
    unique.length === 1 &&
    byTarget.windows.length === 1 &&
    byTarget.linux.length === 1 &&
    byTarget.windows[0].canonical &&
    byTarget.linux[0].canonical &&
    byTarget.windows[0].sha256 &&
    byTarget.linux[0].sha256
  ) {
    return {
      version: unique[0],
      urls: { windows: byTarget.windows[0].url, linux: byTarget.linux[0].url },
      hashes: { windows: byTarget.windows[0].sha256, linux: byTarget.linux[0].sha256 },
    };
  }
  return undefined;
}

function cargoPackages(metadata) {
  if (!metadata || !Array.isArray(metadata.packages)) {
    throw new Error('Cargo metadata contained no package list');
  }
  return metadata.packages.map(pkg => ({
    name: pkg.name,
    version: pkg.version,
    source: pkg.source || 'path',
  }));
}

function diffCargoMetadata(currentMetadata, updatedMetadata) {
  const current = cargoPackages(currentMetadata);
  const updated = cargoPackages(updatedMetadata);
  const groups = new Map();
  for (const [side, packages] of [['current', current], ['updated', updated]]) {
    for (const pkg of packages) {
      const key = `${pkg.name}\0${pkg.source}`;
      const group = groups.get(key) || { name: pkg.name, source: pkg.source, current: [], updated: [] };
      group[side].push(pkg.version);
      groups.set(key, group);
    }
  }

  const changes = [];
  for (const group of groups.values()) {
    const oldVersions = [...group.current];
    const newVersions = [...group.updated];
    for (let index = oldVersions.length - 1; index >= 0; index -= 1) {
      const unchangedIndex = newVersions.indexOf(oldVersions[index]);
      if (unchangedIndex >= 0) {
        oldVersions.splice(index, 1);
        newVersions.splice(unchangedIndex, 1);
      }
    }
    oldVersions.sort(compareVersions);
    newVersions.sort(compareVersions);
    for (let index = 0; index < Math.min(oldVersions.length, newVersions.length); index += 1) {
      changes.push({
        name: group.name,
        version: oldVersions[index],
        latest: newVersions[index],
        source: group.source,
      });
    }
    for (const version of oldVersions.slice(newVersions.length)) {
      changes.push({
        name: group.name,
        version,
        latest: null,
        source: group.source,
      });
    }
    for (const latest of newVersions.slice(oldVersions.length)) {
      changes.push({
        name: group.name,
        version: null,
        latest,
        source: group.source,
      });
    }
  }
  return changes.sort((left, right) => left.name.localeCompare(right.name));
}

function cargoMetadata(manifestPath) {
  return JSON.parse(execFileSync('cargo', [
    'metadata', '--format-version', '1', '--locked', '--manifest-path', manifestPath,
  ], { encoding: 'utf8', maxBuffer: cargoOutputLimit, stdio: ['ignore', 'pipe', 'pipe'] }));
}

function cargoCompatibleUpdates() {
  const sourceDir = path.join(repoRoot, 'src-tauri');
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-cargo-update-'));
  try {
    fs.copyFileSync(path.join(sourceDir, 'Cargo.toml'), path.join(temporaryRoot, 'Cargo.toml'));
    fs.copyFileSync(path.join(sourceDir, 'Cargo.lock'), path.join(temporaryRoot, 'Cargo.lock'));
    fs.mkdirSync(path.join(temporaryRoot, 'src'));
    fs.writeFileSync(path.join(temporaryRoot, 'src', 'lib.rs'), '');
    const manifestPath = path.join(temporaryRoot, 'Cargo.toml');
    const current = cargoMetadata(path.join(sourceDir, 'Cargo.toml'));
    execFileSync('cargo', ['update', '--manifest-path', manifestPath], {
      encoding: 'utf8',
      maxBuffer: cargoOutputLimit,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return diffCargoMetadata(current, cargoMetadata(manifestPath));
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function printCargoReport(updates) {
  if (!updates.length) {
    console.log('Rust Cargo: current');
    return 0;
  }
  console.log(`Rust Cargo: ${updates.length} compatible locked package update(s)`);
  for (const update of updates) {
    console.log(`  ${update.name}: ${update.version ?? '(absent)'} -> ${update.latest ?? '(removed)'}`);
  }
  return updates.length;
}

function npmUpdateRows(outdated, { cwd = process.cwd(), lockfilePackages = {} } = {}) {
  if (!outdated || typeof outdated !== 'object' || Array.isArray(outdated)) {
    throw new Error('npm outdated response was not a package map');
  }

  const lockfileEntryAtLocation = location => {
    if (typeof location !== 'string' || !location.trim()) return undefined;
    let lockfilePath = location.trim().replaceAll('\\', '/');
    if (path.isAbsolute(location)) {
      const relativePath = path.relative(cwd, location);
      if (path.isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith(`..${path.sep}`)) {
        return undefined;
      }
      lockfilePath = relativePath.split(path.sep).join('/');
    }
    lockfilePath = lockfilePath.replace(/^\.\//, '');
    if (lockfilePath === '..' || lockfilePath.startsWith('../')) return undefined;
    return lockfilePackages[lockfilePath];
  };
  const lockfileEntriesForName = name => {
    const suffix = `/node_modules/${name}`;
    return Object.entries(lockfilePackages)
      .filter(([lockfilePath]) => lockfilePath === `node_modules/${name}` || lockfilePath.endsWith(suffix))
      .map(([, entry]) => ({ entry, version: normalizeVersion(entry?.version), bundled: entry?.inBundle === true }))
      .filter(entry => entry.version);
  };

  const rows = new Map();
  for (const [name, value] of Object.entries(outdated)) {
    const entriesForName = lockfileEntriesForName(name);
    const root = lockfilePackages[''];
    const rootEntry = lockfilePackages[`node_modules/${name}`];
    const range = root?.dependencies?.[name] ?? root?.devDependencies?.[name]
      ?? root?.optionalDependencies?.[name];
    const directRange = typeof range === 'string' && semver.validRange(range);
    const records = Array.isArray(value) ? value : [value];
    if (!records.length) throw new Error(`npm outdated returned an empty record list for ${name}`);
    const normalizedRecords = records.map(info => {
      if (!info || typeof info !== 'object' || Array.isArray(info)) {
        throw new Error(`npm outdated response for ${name} was not a package record`);
      }
      const locatedEntry = lockfileEntryAtLocation(info.location);
      const installedVersion = normalizeVersion(info.current);
      const locatedVersion = normalizeVersion(locatedEntry?.version);
      const matchingEntries = installedVersion
        ? entriesForName.filter(entry => entry.version === installedVersion)
        : entriesForName;
      const couldBeDirect = directRange && !locatedEntry
        && matchingEntries.some(candidate => candidate.entry === rootEntry);
      if (couldBeDirect && matchingEntries.length > 1) {
        throw new Error(`npm outdated reported an ambiguous direct dependency for ${name}`);
      }
      return {
        info,
        direct: Boolean(directRange && rootEntry && (locatedEntry === rootEntry || couldBeDirect)),
        installedVersion,
        locatedVersion,
        bundled: (locatedEntry?.inBundle === true && (!installedVersion || installedVersion === locatedVersion))
          || (!info.location && matchingEntries.length > 0
            && matchingEntries.every(entry => entry.bundled)),
        wanted: normalizeVersion(info.wanted),
        latest: normalizeVersion(info.latest),
      };
    });
    for (const record of normalizedRecords) {
      if (!record.wanted || !record.latest) {
        throw new Error(`npm outdated response for ${name} omitted wanted or latest version`);
      }
      if (!semver.valid(record.wanted) || !semver.valid(record.latest)
          || (record.info.current != null && !semver.valid(record.installedVersion))) {
        throw new Error(`npm outdated reported an invalid version for ${name}`);
      }
    }

    const unresolved = normalizedRecords
      .map((record, index) => ({ record, index }))
      .filter(({ record }) => !record.installedVersion && !record.locatedVersion);
    const lockVersions = unresolved.length ? entriesForName.map(entry => entry.version) : [];
    const resolvedLockVersions = new Map();
    if (lockVersions.length === 1) {
      for (const { index } of unresolved) resolvedLockVersions.set(index, lockVersions[0]);
    } else if (lockVersions.length > 1) {
      if (lockVersions.length !== unresolved.length) {
        throw new Error(`npm outdated response for ${name} omitted locations for duplicate package-lock entries`);
      }

      const remainingLockVersions = [...lockVersions];
      const remainingRecords = [];
      for (const { record, index } of unresolved) {
        const wanted = semver.valid(record.wanted);
        if (!wanted) continue;
        const exactIndex = remainingLockVersions.findIndex(version => semver.valid(version)
          && semver.eq(version, wanted));
        if (exactIndex >= 0) {
          resolvedLockVersions.set(index, remainingLockVersions.splice(exactIndex, 1)[0]);
        } else {
          remainingRecords.push({ record, index, wanted });
        }
      }

      if (remainingRecords.length !== remainingLockVersions.length) {
        throw new Error(`npm outdated response for ${name} could not be matched safely to package-lock entries`);
      }
      remainingRecords.sort((left, right) => semver.compare(left.wanted, right.wanted));
      remainingLockVersions.sort((left, right) => {
        const leftVersion = semver.valid(left);
        const rightVersion = semver.valid(right);
        if (!leftVersion || !rightVersion) {
          throw new Error(`npm lockfile contains a non-semver duplicate for ${name}`);
        }
        return semver.compare(leftVersion, rightVersion);
      });
      remainingRecords.forEach(({ index }, offset) => {
        resolvedLockVersions.set(index, remainingLockVersions[offset]);
      });
    }

    // npm --all may report different "wanted" versions for the same physical
    // package. A peer's wider range cannot relax Firelink's own constraint.
    const directWanted = semver.maxSatisfying(
      normalizedRecords.filter(row => row.direct).map(row => row.wanted),
      directRange || '*',
    );
    for (const [index, record] of normalizedRecords.entries()) {
      const currentVersions = record.installedVersion
        ? [record.installedVersion]
        : record.locatedVersion
          ? [record.locatedVersion]
          : resolvedLockVersions.has(index)
            ? [resolvedLockVersions.get(index)]
            : [];
      // npm can include optional or peer packages that are absent from both
      // this host's physical tree and the lockfile. They are not resolved
      // Firelink dependencies. When lock entries exist, map them to records
      // by physical location or the matching npm `wanted` version.
      if (!currentVersions.length) continue;

      for (const current of currentVersions) {
        if (!semver.valid(current)) throw new Error(`Invalid lockfile version for ${name}`);
        const wanted = record.direct ? directWanted ?? current : record.wanted;
        const requiresRangeChange = record.direct && semver.gte(current, wanted)
          && semver.gt(record.latest, current) && !semver.satisfies(record.latest, directRange);
        if (!requiresRangeChange && semver.gte(current, wanted)) continue;

        const key = `${name}\0${current}\0${wanted}\0${record.latest}\0${record.bundled}`;
        const row = rows.get(key) || {
          name,
          current,
          wanted,
          ...(requiresRangeChange ? { requiresRangeChange: true } : {}),
          latest: record.latest,
          lockfileOnly: !record.installedVersion,
          dependents: new Set(),
        };
        if (record.bundled) row.bundled = true;
        row.lockfileOnly = row.lockfileOnly && !record.installedVersion;
        if (typeof record.info.dependent === 'string' && record.info.dependent.trim()) {
          row.dependents.add(record.info.dependent.trim());
        }
        rows.set(key, row);
      }
    }
  }

  return [...rows.values()]
    .map(row => ({ ...row, dependents: [...row.dependents].sort() }))
    .sort((left, right) => left.name.localeCompare(right.name)
      || left.current.localeCompare(right.current)
      || left.wanted.localeCompare(right.wanted));
}

function hasUpdateCheckFailures({
  outdatedCount,
  engineIssueCount,
  providerFailures,
  providerBehind,
}) {
  return outdatedCount > 0
    || engineIssueCount > 0
    || providerFailures.length > 0
    || providerBehind.length > 0;
}

function printNpmReport(label, outdated, cwd) {
  let lockfilePackages = {};
  if (Object.keys(outdated).length > 0) {
    const lockfilePath = path.join(cwd, 'package-lock.json');
    const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
    if (!lockfile.packages || typeof lockfile.packages !== 'object' || Array.isArray(lockfile.packages)) {
      throw new Error(`npm lockfile did not contain a package map: ${lockfilePath}`);
    }
    lockfilePackages = lockfile.packages;
  }
  const rows = npmUpdateRows(outdated, { cwd, lockfilePackages });
  if (!rows.length) {
    console.log(`${label}: current`);
    return 0;
  }
  const actionable = rows.filter(row => !row.bundled && !row.requiresRangeChange);
  const bundled = rows.filter(row => row.bundled);
  console.log(`${label}: ${actionable.length} compatible package update(s)`);
  for (const row of rows) {
    const dependents = row.dependents.length ? ` via ${row.dependents.join(', ')}` : '';
    const source = row.lockfileOnly ? ' (from lockfile)' : '';
    const bundleNote = row.bundled ? ' [bundled; update via containing package]' : '';
    const update = row.requiresRangeChange
      ? `${row.latest} [outside declared range]`
      : `${row.wanted} (latest ${row.latest})`;
    console.log(`  ${row.name}: ${row.current}${source} -> ${update}${dependents}${bundleNote}`);
  }
  if (bundled.length) console.log(`  ${bundled.length} bundled dependency update(s) require a new containing package`);
  // Bundled dependencies cannot be updated independently, but they are still
  // outdated and must prevent the overall report from claiming everything is current.
  return rows.length;
}

const packagedTargets = ['aarch64-apple-darwin'];
const sourceTargets = ['x86_64-pc-windows-msvc', 'x86_64-unknown-linux-gnu'];
const desktopTargets = [...packagedTargets, ...sourceTargets];

function engineLockRows(lock, packaged) {
  const rows = [];
  const requiredTargets = packaged ? packagedTargets : sourceTargets;
  const requiredEngines = ['yt-dlp', 'quickjs', 'ffmpeg', 'aria2c'];
  for (const target of new Set([...requiredTargets, ...Object.keys(lock.targets ?? {})])) {
    const entry = lock.targets?.[target];
    const engines = packaged ? entry?.engines : entry;
    for (const engine of new Set([...requiredEngines, ...Object.keys(engines ?? {})])) {
      const meta = engines?.[engine];
      if (!meta || typeof meta.version !== 'string' || !meta.version.trim()
          || typeof meta.url !== 'string' || !meta.url.trim()) {
        throw new Error(`Missing or incomplete engine lock entry: ${target} ${engine}`);
      }
      rows.push({
        target, engine, version: meta.version, url: meta.url, sha256: meta.sha256,
        ...(packaged ? { sourceSha256: meta.sourceSha256 } : {}),
      });
    }
  }
  return rows;
}

function checkRows(
  rows,
  latestByEngine,
  latestByTargetEngine = {},
  latestUrlsByTargetEngine = {},
  targetSpecificEngines = new Set(),
  latestHashesByTargetEngine = {},
  latestHashesByUrl = {},
  providerStatusesByTargetEngine = {},
  providerStatusesByEngine = {},
) {
  const report = {
    rows: [],
    counts: {
      current: 0,
      outdated: 0,
      'hash-mismatch': 0,
      'provider-behind': 0,
      unverified: 0,
    },
  };

  const providerStatus = value => {
    if (!value) return undefined;
    if (typeof value === 'string') return { status: value };
    return value;
  };

  const printRow = rowResult => {
    const wanted = rowResult.latest || 'unavailable';
    console.log(`  ${rowResult.target} ${rowResult.engine}: ${rowResult.current} -> ${wanted} ${rowResult.status}`);
    if (rowResult.reason) console.log(`    reason: ${rowResult.reason}`);
    if (rowResult.source) console.log(`    source: ${rowResult.source}`);
    if (rowResult.hash) {
      console.log(`    source sha256: ${rowResult.hash.current || 'missing'} -> ${rowResult.hash.latest || 'unavailable'}`);
    }
  };

  for (const row of rows) {
    const targetSpecific = targetSpecificEngines.has(row.engine);
    const targetKey = `${row.target}:${row.engine}`;
    const provider = providerStatus(
      providerStatusesByTargetEngine[targetKey] || providerStatusesByEngine[row.engine],
    );
    const latest = targetSpecific
      ? latestByTargetEngine[targetKey]
      : latestByTargetEngine[targetKey] || latestByEngine[row.engine];

    if (provider?.status === 'provider-behind' || provider?.status === 'unverified') {
      const rowResult = {
        ...row,
        current: normalizeVersion(row.version),
        latest: latest ? normalizeVersion(latest) : undefined,
        status: provider.status,
        reason: provider.detail,
      };
      report.rows.push(rowResult);
      report.counts[provider.status] += 1;
      printRow(rowResult);
      continue;
    }

    if (typeof latest !== 'string' || !latest.trim()) {
      const rowResult = {
        ...row,
        current: normalizeVersion(row.version),
        latest: undefined,
        status: 'unverified',
        reason: `${targetSpecific ? 'target-specific provider' : 'latest provider'} version is unavailable`,
      };
      report.rows.push(rowResult);
      report.counts.unverified += 1;
      printRow(rowResult);
      continue;
    }

    const current = normalizeVersion(row.version);
    const wanted = normalizeVersion(latest);
    const latestUrl = latestUrlsByTargetEngine[targetKey];
    const versionOutdated = compareVersions(current, wanted) < 0;
    const sourceOutdated = Boolean(latestUrl && row.url !== latestUrl);
    const latestHash = latestHashesByTargetEngine[targetKey]
      || (['yt-dlp', 'quickjs', 'ffmpeg'].includes(row.engine)
        ? undefined
        : latestHashesByUrl[row.url]);
    // A packaged engine has two distinct identities. Only the source archive
    // is comparable to the provider, even when its lock field is missing.
    const checkedHash = Object.hasOwn(row, 'sourceSha256') ? row.sourceSha256 : row.sha256;
    const currentHash = typeof checkedHash === 'string' ? checkedHash.toLowerCase() : '';
    const hashMismatch = Boolean(latestHash && currentHash !== latestHash);
    const isOfficialFfmpegTarball = row.engine === 'ffmpeg'
      && typeof row.url === 'string'
      && row.url.startsWith('https://ffmpeg.org/releases/')
      && (!latestUrl || row.url === latestUrl);
    const hasLockHash = Object.hasOwn(row, 'sha256') || Object.hasOwn(row, 'sourceSha256');
    const invalidLockHash = hasLockHash && !/^[a-f0-9]{64}$/.test(currentHash);
    const hashUnavailable = invalidLockHash || (hasLockHash && !isOfficialFfmpegTarball && !latestHash);
    const status = versionOutdated || sourceOutdated
      ? 'outdated'
      : hashMismatch
        ? 'hash-mismatch'
        : hashUnavailable ? 'unverified' : 'current';

    const rowResult = {
      ...row,
      current,
      latest: wanted,
      status,
      source: sourceOutdated ? `${row.url} -> ${latestUrl}` : undefined,
      hash: hashMismatch || hashUnavailable
        ? { current: checkedHash, latest: latestHash }
        : undefined,
      reason: invalidLockHash
        ? 'lock has no valid source SHA-256 digest'
        : hashUnavailable ? 'provider did not supply a verifiable SHA-256 digest' : undefined,
    };
    report.rows.push(rowResult);
    report.counts[status] += 1;
    printRow(rowResult);
  }
  return report;
}

async function main() {
  let outdatedCount = 0;

  outdatedCount += printNpmReport('root npm', npmOutdated(repoRoot), repoRoot);
  outdatedCount += printNpmReport(
    'Browser extension npm',
    npmOutdated(path.join(repoRoot, 'Extensions', 'Browser')),
    path.join(repoRoot, 'Extensions', 'Browser')
  );
  outdatedCount += printCargoReport(cargoCompatibleUpdates());

  const ffmpegStablePromise = latestFfmpegStable();
  const providerChecks = [
    ['yt-dlp latest release', async () => ({
      status: 'available',
      value: await githubLatest('yt-dlp/yt-dlp'),
    })],
    ['QuickJS latest release', async () => ({
      status: 'available',
      value: await githubLatest('quickjs-ng/quickjs'),
    })],
    ['aria2 latest release', async () => ({
      status: 'available',
      value: await githubLatest('aria2/aria2'),
    })],
    [
      'FFmpeg stable release',
      async () => {
        const version = await ffmpegStablePromise;
        if (!version) throw new Error('FFmpeg release provider response has no usable version');
        return { status: 'available', value: version };
      },
    ],
  ];
  const providerResults = await Promise.allSettled(providerChecks.map(([, check]) => check()));
  const providerFailures = [];
  const providerBehind = [];
  const providerOutcomes = providerChecks.map(([label], index) => {
    const result = providerResults[index];
    if (result.status === 'rejected') {
      const detail = result.reason instanceof Error ? result.reason.message : String(result.reason);
      return { status: 'unverified', detail, label };
    }
    if (
      !result.value ||
      !['available', 'provider-behind'].includes(result.value.status)
    ) {
      return { status: 'unverified', detail: 'provider returned an invalid result', label };
    }
    return { ...result.value, label };
  });
  for (const [index, [label]] of providerChecks.entries()) {
    const outcome = providerOutcomes[index];
    if (outcome.status === 'unverified') {
      providerFailures.push(label);
      console.error(`provider unavailable: ${label}: ${outcome.detail}`);
    } else if (outcome.status === 'provider-behind') {
      providerBehind.push(label);
      console.error(`provider behind: ${label}: ${outcome.detail}`);
    }
  }
  const providerValue = index =>
    providerOutcomes[index].status === 'available' ? providerOutcomes[index].value : undefined;
  const ytDlp = providerValue(0);
  const quickjs = providerValue(1);
  const aria2 = providerValue(2);
  const ffmpeg = providerValue(3);
  const latestByEngine = {
    'yt-dlp': ytDlp?.tag_name,
    quickjs: quickjs?.tag_name,
    aria2c: aria2?.tag_name,
    ffmpeg,
  };
  const latestByTargetEngine = {};
  const assetData = providerAssetHashes({ ytDlp, quickjs, aria2 });
  const latestUrlsByTargetEngine = { ...assetData.urlsByTargetEngine };
  const latestHashesByTargetEngine = { ...assetData.hashesByTargetEngine };
  const latestHashesByUrl = assetData.hashesByUrl;
  const providerStatus = outcome => outcome.status === 'available'
    ? undefined
    : { status: outcome.status, detail: outcome.detail };
  const providerStatusesByEngine = {
    'yt-dlp': providerStatus(providerOutcomes[0]),
    quickjs: providerStatus(providerOutcomes[1]),
    aria2c: providerStatus(providerOutcomes[2]),
    ffmpeg: providerStatus(providerOutcomes[3]),
  };
  const providerStatusesByTargetEngine = {};
  async function checkSource(engine, release, resolveSource, targets) {
    if (!release) return;
    try {
      const source = await resolveSource(release);
      for (const target of targets) {
        const key = `${target}:${engine}`;
        latestUrlsByTargetEngine[key] = source.url;
        latestHashesByTargetEngine[key] = source.sha256;
      }
    } catch (error) {
      for (const target of targets) {
        providerStatusesByTargetEngine[`${target}:${engine}`] = {
          status: 'unverified', detail: error.message,
        };
      }
    }
  }
  await Promise.all([
    checkSource('quickjs', quickjs, quickjsSource, packagedTargets),
    checkSource('aria2c', aria2, aria2Source, desktopTargets),
  ]);
  if (ffmpeg) {
    const ffmpegSourceUrl = `https://ffmpeg.org/releases/ffmpeg-${normalizeVersion(ffmpeg)}.tar.xz`;
    for (const target of desktopTargets) {
      latestByTargetEngine[`${target}:ffmpeg`] = ffmpeg;
      latestUrlsByTargetEngine[`${target}:ffmpeg`] = ffmpegSourceUrl;
    }
  }
  const displayVersion = value => (value ? normalizeVersion(value) : 'unavailable');

  console.log('\nlatest engines:');
  for (const [engine, version] of Object.entries(latestByEngine)) {
    console.log(`  ${engine}: ${displayVersion(version)}`);
  }

  const targetSpecificEngines = new Set(['ffmpeg']);
  const engineReports = [];
  const runEngineCheck = (label, rows) => {
    const report = checkRows(
      rows,
      latestByEngine,
      latestByTargetEngine,
      latestUrlsByTargetEngine,
      targetSpecificEngines,
      latestHashesByTargetEngine,
      latestHashesByUrl,
      providerStatusesByTargetEngine,
      providerStatusesByEngine,
    );
    engineReports.push({ label, ...report });
    return report;
  };

  console.log('\nengine source lock:');
  runEngineCheck(
    'engine source lock',
    engineLockRows(parseJsonFile('engine-sources.lock.json'), false),
  );

  console.log('\npackaged engine lock:');
  runEngineCheck(
    'packaged engine lock',
    engineLockRows(parseJsonFile('engines.lock.json'), true),
  );

  const engineCounts = engineReports.reduce((totals, report) => {
    for (const [status, count] of Object.entries(report.counts)) totals[status] += count;
    return totals;
  }, { current: 0, outdated: 0, 'hash-mismatch': 0, 'provider-behind': 0, unverified: 0 });
  const engineIssueCount = Object.entries(engineCounts)
    .filter(([status]) => status !== 'current')
    .reduce((total, [, count]) => total + count, 0);

  if (engineIssueCount > 0) {
    console.error('\nengine row status summary:');
    for (const [status, count] of Object.entries(engineCounts)) {
      if (status !== 'current' && count > 0) console.error(`  ${status}: ${count}`);
    }
  }

  if (outdatedCount > 0) {
    console.error(`\n${outdatedCount} outdated item(s) found.`);
  }
  if (providerFailures.length > 0) {
    console.error(`\n${providerFailures.length} provider check(s) unavailable; refusing to claim that all updates are current.`);
  }
  if (providerBehind.length > 0) {
    console.error(`\n${providerBehind.length} provider build check(s) are behind the latest stable release; refusing to claim that all updates are current.`);
  }
  if (hasUpdateCheckFailures({ outdatedCount, engineIssueCount, providerFailures, providerBehind })) {
    process.exit(1);
  }
  console.log('\nAll checked packages and engines are current.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}

export {
  engineLockRows,
  aria2Source,
  quickjsSource,
  checkRows,
  diffCargoMetadata,
  fetchJson,
  fetchText,
  fetchWithContext,
  hasUpdateCheckFailures,
  latestBtbnFfmpegStableBuild,
  latestMartinRiedlMacArm64Release,
  npmExecutable,
  npmOutdated,
  npmUpdateRows,
  printNpmReport,
  providerAssetHashes,
};
