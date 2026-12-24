#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { collectRegularFiles, sha256 } from './engine-payload-integrity.js';
import { assertQuickJsDigest, buildPayloadProvenance } from './engine-payload-manifest.js';
import { downloadEngineArchive } from './engine-download.js';
import {
  promoteDirectory,
  recoverInterruptedPromotion,
  removeOrphanedProvisioningDirectories,
  removePathWithRetry,
} from './engine-payload-promotion.js';
import { assertAria2RouteSource } from './aria2-route-contract.js';
import {
  getAria2BuildScriptSha256,
  restoreAria2Cache,
  saveAria2Cache,
  validateAria2Cache,
} from './engine-aria2-cache.js';
import { assertProvisioningTarget } from './engine-workspace.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const execFileAsync = promisify(execFile);
const sourceLock = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'engine-sources.lock.json'), 'utf8')
);

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const target = argValue('--target')
  || process.env.FIRELINK_TARGET_TRIPLE
  || process.env.TAURI_ENV_TARGET_TRIPLE;
if (!target) {
  console.error('Pass --target <Rust target triple>.');
  process.exit(1);
}

try {
  assertProvisioningTarget(target);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const targetSources = sourceLock.targets?.[target];
if (!targetSources) {
  console.error(`No source lock exists for ${target}.`);
  process.exit(1);
}

if (targetSources.aria2c?.firelinkRouteContract) {
  try {
    assertAria2RouteSource(targetSources.aria2c, target);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

const destination = path.join(repoRoot, 'src-tauri', 'provisioned-engines', target);
const isWindows = target.includes('windows');
const isLinux = target.includes('linux');
const executableSuffix = isWindows ? '.exe' : '';
const provisioningAbortController = new AbortController();
const signalNames = process.platform === 'win32'
  ? ['SIGINT', 'SIGTERM']
  : ['SIGINT', 'SIGTERM', 'SIGHUP'];
const signalHandlers = new Map();
for (const signalName of signalNames) {
  const handler = () => {
    if (!provisioningAbortController.signal.aborted) {
      provisioningAbortController.abort(new Error(`Engine provisioning interrupted by ${signalName}`));
    }
  };
  signalHandlers.set(signalName, handler);
  process.on(signalName, handler);
}

let temporary;
let payloadDestination;

function throwIfProvisioningAborted() {
  if (provisioningAbortController.signal.aborted) {
    throw provisioningAbortController.signal.reason;
  }
}

async function download(name, source) {
  throwIfProvisioningAborted();
  const sourcePath = new URL(source.url).pathname;
  const archiveExtension = ['.tar.xz', '.tar.gz', '.tgz', '.zip'].find(ext => sourcePath.endsWith(ext));
  const isArchive = Boolean(archiveExtension);
  const fileName = isArchive
    ? `${name}${archiveExtension}`
    : path.basename(sourcePath) || name;
  const archive = path.join(temporary, fileName);
  await downloadEngineArchive({
    name,
    url: source.url,
    archive,
    expectedSha256: source.sha256,
    signal: provisioningAbortController.signal,
  });
  throwIfProvisioningAborted();
  const extracted = path.join(temporary, `${name}-extracted`);
  fs.mkdirSync(extracted);
  if (!isArchive) {
    fs.copyFileSync(archive, path.join(extracted, fileName));
    return extracted;
  }
  if (archive.endsWith('.zip') && process.platform !== 'win32') {
    await execFileAsync('unzip', ['-q', archive, '-d', extracted], {
      stdio: 'inherit',
      signal: provisioningAbortController.signal,
    });
  } else {
    await execFileAsync('tar', ['-xf', archive, '-C', extracted], {
      stdio: 'inherit',
      signal: provisioningAbortController.signal,
    });
  }
  throwIfProvisioningAborted();
  return extracted;
}

function findFile(root, names) {
  const wanted = new Set(names.map(name => name.toLowerCase()));
  const matches = [];
  const walk = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && wanted.has(entry.name.toLowerCase())) matches.push(file);
    }
  };
  walk(root);
  if (matches.length !== 1) {
    throw new Error(`Expected one of [${names.join(', ')}] under ${root}, found ${matches.length}`);
  }
  return matches[0];
}

function findConfigureSourceRoot(directory, name, marker = 'configure') {
  const roots = fs.readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && fs.existsSync(path.join(directory, entry.name, marker)))
    .map(entry => path.join(directory, entry.name));
  if (roots.length !== 1) throw new Error(`${name} archive must contain exactly one source root`);
  return roots[0];
}

function copyExecutable(source, engine) {
  const output = path.join(payloadDestination, `${engine}-${target}${executableSuffix}`);
  fs.copyFileSync(source, output);
  if (!isWindows) fs.chmodSync(output, 0o755);
}

function writePayloadManifest() {
  const files = collectRegularFiles(payloadDestination, {
    ignoredNames: ['payload-manifest.json'],
  });
  const manifest = {
    schemaVersion: 1,
    target,
    generatedFrom: buildPayloadProvenance(targetSources),
    files: Object.fromEntries(
      files.map(file => [
        path.relative(payloadDestination, file).split(path.sep).join('/'),
        sha256(file)
      ])
    )
  };
  assertQuickJsDigest(manifest.files, targetSources, target);
  fs.writeFileSync(
    path.join(payloadDestination, 'payload-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`
  );
}

try {
  const destinationParent = path.dirname(destination);
  fs.mkdirSync(destinationParent, { recursive: true });
  recoverInterruptedPromotion(destination);
  await removeOrphanedProvisioningDirectories(destinationParent, target);
  throwIfProvisioningAborted();
  // Keep staging on the destination filesystem so the final rename is atomic.
  temporary = fs.mkdtempSync(
    path.join(destinationParent, `.firelink-engines-${target}-${process.pid}-`)
  );
  payloadDestination = path.join(temporary, 'payload');
  fs.mkdirSync(payloadDestination, { recursive: true });

  const ytdlp = await download('yt-dlp', targetSources['yt-dlp']);
  copyExecutable(
    findFile(ytdlp, isWindows ? ['yt-dlp.exe'] : ['yt-dlp_linux']),
    'yt-dlp'
  );
  fs.cpSync(path.join(ytdlp, '_internal'), path.join(payloadDestination, '_internal'), {
    recursive: true,
    preserveTimestamps: true
  });

  const quickjs = await download('quickjs', targetSources.quickjs);
  copyExecutable(
    findFile(quickjs, isWindows ? ['qjs-windows-x86_64.exe', 'qjs.exe'] : ['qjs-linux-x86_64', 'qjs']),
    'quickjs'
  );

  const ffmpeg = await download('ffmpeg', targetSources.ffmpeg);
  if (targetSources.ffmpeg.buildFromSource === true) {
    const ffmpegSourceRoot = findConfigureSourceRoot(ffmpeg, 'FFmpeg');
    const sources = [ffmpegSourceRoot];
    if (isLinux) {
      const xmlSource = targetSources.ffmpeg.libxml2;
      if (!xmlSource) throw new Error('Linux FFmpeg requires a pinned libxml2 source archive.');
      const libxml2 = await download('libxml2', xmlSource);
      const libxml2SourceRoot = findConfigureSourceRoot(libxml2, 'libxml2');
      sources.push(libxml2SourceRoot);
      fs.copyFileSync(
        path.join(libxml2SourceRoot, 'Copyright'),
        path.join(payloadDestination, 'libxml2-COPYRIGHT.txt'),
      );
    }
    const bash = isWindows ? path.join(process.env.FIRELINK_MSYS2_ROOT || 'C:/msys64', 'usr/bin/bash.exe') : 'bash';
    await execFileAsync(bash, [path.join(repoRoot, 'scripts/ffmpeg/build.sh').replaceAll('\\', '/'), ...sources], {
      signal: provisioningAbortController.signal,
      env: { ...process.env, ...(isWindows ? { MSYSTEM: 'UCRT64' } : {}) },
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30 * 60 * 1000,
    });
    copyExecutable(path.join(ffmpegSourceRoot, 'firelink-build', `ffmpeg${executableSuffix}`), 'ffmpeg');
  } else {
    copyExecutable(findFile(ffmpeg, isWindows ? ['ffmpeg.exe'] : ['ffmpeg']), 'ffmpeg');
  }

  const aria2Source = targetSources.aria2c;
  if (aria2Source.buildFromSource !== true || aria2Source.allocationTelemetry !== true) {
    throw new Error('Aria2 provisioning requires the allocation telemetry source build.');
  }
  const patchFile = path.join(repoRoot, aria2Source.patch);
  if (sha256(patchFile) !== aria2Source.patchSha256) throw new Error('Aria2 source patch checksum mismatch');

  const aria2CacheRoot = process.env.FIRELINK_ARIA2_CACHE_DIR
    || path.join(destinationParent, '.aria2-cache', target);
  const buildScriptSha256 = getAria2BuildScriptSha256(repoRoot);
  const toolchainFingerprint = process.env.FIRELINK_TOOLCHAIN_FINGERPRINT || null;

  const cacheValidation = validateAria2Cache({
    aria2CacheRoot,
    target,
    aria2Source,
    buildScriptSha256,
    toolchainFingerprint,
    executableSuffix,
  });

  if (cacheValidation.valid) {
    restoreAria2Cache({
      aria2CacheRoot,
      payloadDestination,
      manifest: cacheValidation.manifest,
      target,
      executableSuffix,
      isWindows,
    });
    console.log(`Reused cached Aria2 build from ${aria2CacheRoot}`);
  } else {
    const aria2 = await download('aria2c', targetSources.aria2c);
    const sourceRoots = fs.readdirSync(aria2, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && fs.existsSync(path.join(aria2, entry.name, 'configure.ac')))
      .map(entry => path.join(aria2, entry.name));
    if (sourceRoots.length !== 1) throw new Error('Aria2 archive must contain exactly one source root');
    const [sourceRoot] = sourceRoots;
    const aria2Env = { ...process.env, ...(isWindows ? { MSYSTEM: 'UCRT64' } : {}) };
    const extraCacheFiles = [];
    if (isLinux) {
      const opensslSource = aria2Source.openssl;
      if (!opensslSource) throw new Error('Linux Aria2 requires a pinned OpenSSL source archive.');
      const openssl = await download('openssl', opensslSource);
      const opensslSourceRoot = findConfigureSourceRoot(openssl, 'OpenSSL', 'Configure');
      aria2Env.FIRELINK_LINUX_OPENSSL_SOURCE = opensslSourceRoot;
      fs.copyFileSync(
        path.join(opensslSourceRoot, 'LICENSE.txt'),
        path.join(payloadDestination, 'openssl-LICENSE.txt'),
      );
      extraCacheFiles.push('openssl-LICENSE.txt');
    }
    const bash = isWindows ? path.join(process.env.FIRELINK_MSYS2_ROOT || 'C:/msys64', 'usr/bin/bash.exe') : 'bash';
    await execFileAsync(bash, [path.join(repoRoot, 'scripts/aria2/build.sh').replaceAll('\\', '/'), sourceRoot, patchFile], {
      signal: provisioningAbortController.signal,
      env: aria2Env,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30 * 60 * 1000,
    });
    copyExecutable(path.join(sourceRoot, 'firelink-build', 'src', `aria2c${executableSuffix}`), 'aria2c');
    const aria2Runtime = path.join(sourceRoot, 'aria2-libs');
    if (fs.existsSync(aria2Runtime)) {
      fs.cpSync(aria2Runtime, path.join(payloadDestination, 'aria2-libs'), {
        recursive: true,
        preserveTimestamps: true,
      });
    }

    try {
      await saveAria2Cache({
        aria2CacheRoot,
        payloadDestination,
        target,
        aria2Source,
        buildScriptSha256,
        toolchainFingerprint,
        executableSuffix,
        aria2Runtime,
        extraFiles: extraCacheFiles,
        isWindows,
      });
      console.log(`Saved built Aria2 cache to ${aria2CacheRoot}`);
    } catch (cacheError) {
      console.warn(`Could not save Aria2 build cache: ${cacheError.message}`);
    }
  }

  writePayloadManifest();
  throwIfProvisioningAborted();
  await promoteDirectory(payloadDestination, destination);
  console.log(`Provisioned locked engine payload at ${destination}`);
} finally {
  if (temporary) {
    try {
      await removePathWithRetry(temporary);
    } catch (cleanupError) {
      if (provisioningAbortController.signal.aborted) {
        console.warn(`Could not remove temporary directory during abort: ${cleanupError.message}`);
      } else {
        throw cleanupError;
      }
    }
  }
  for (const [signalName, handler] of signalHandlers) {
    process.removeListener(signalName, handler);
  }
}
