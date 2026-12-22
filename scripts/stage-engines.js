#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectRegularFiles, sha256, treeDigest } from './engine-payload-integrity.js';
import { readAndValidatePayloadManifest } from './engine-payload-manifest.js';
import { promoteDirectory, removePathWithRetry } from './engine-payload-promotion.js';
import {
  assertSafeOutputRoot,
  resolveOutputRoot,
  resolveTargetTriple,
} from './engine-workspace.js';
import { assertAria2RouteSource } from './aria2-route-contract.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const binariesRoot = path.join(repoRoot, 'src-tauri', 'binaries');
const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'engines.lock.json'), 'utf8'));
const sourceLock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'engine-sources.lock.json'), 'utf8'));

const target = resolveTargetTriple();
const outputRoot = assertSafeOutputRoot(resolveOutputRoot(), [
  repoRoot,
  path.join(repoRoot, 'src-tauri'),
  path.join(repoRoot, 'src-tauri', 'engine-dist'),
]);
const isWindowsTarget = target.includes('windows');
const suffix = isWindowsTarget ? '.exe' : '';
const engines = ['yt-dlp', 'aria2c', 'ffmpeg', 'quickjs'];
const expectedNames = engines.map(engine => `${engine}-${target}${suffix}`);
const targetLock = lock.targets?.[target];

const configuredSource = process.env.FIRELINK_ENGINE_SOURCE_DIR
  ? path.resolve(process.env.FIRELINK_ENGINE_SOURCE_DIR)
  : null;
const canonicalSource = path.join(binariesRoot, target);
const provisionedSource = path.join(repoRoot, 'src-tauri', 'provisioned-engines', target);
const legacyMacSource = target.endsWith('apple-darwin') ? binariesRoot : null;
const candidates = configuredSource
  ? [configuredSource]
  : [canonicalSource, provisionedSource, legacyMacSource];
const source = candidates
  .filter(Boolean)
  .find(candidate => expectedNames.every(name => fs.existsSync(path.join(candidate, name))));

if (!source) {
  console.error(`No complete engine payload found for ${target}.`);
  console.error(`Expected source directory: ${configuredSource ?? canonicalSource}`);
  console.error(`Expected files: ${expectedNames.join(', ')}`);
  process.exit(1);
}

// A promotion must never rename away its own source or recursively stage
// files from its private workspace.
const destination = path.join(outputRoot, target);
assertSafeOutputRoot(outputRoot, [source]);
assertSafeOutputRoot(source, [destination]);

function verifyStagedPayload(root) {
  if (!targetLock) {
    const sourceTargetLock = sourceLock.targets?.[target];
    if (!sourceTargetLock) {
      throw new Error(`No source lock exists for the provisioned engine target ${target}.`);
    }
    const manifest = readAndValidatePayloadManifest(root, sourceTargetLock, target);
    if (sourceTargetLock.ffmpeg?.libxml2 && !manifest.files['libxml2-COPYRIGHT.txt']) {
      throw new Error('Missing required libxml2-COPYRIGHT.txt in the FFmpeg payload.');
    }
    if (sourceTargetLock.aria2c?.openssl && !manifest.files['openssl-LICENSE.txt']) {
      throw new Error('Missing required openssl-LICENSE.txt in the Aria2 payload.');
    }
    if (manifest.generatedFrom?.aria2c?.firelinkRouteContract) {
      assertAria2RouteSource(manifest.generatedFrom.aria2c, target);
    }
    return;
  }

  if (targetLock.engines?.aria2c?.firelinkRouteContract) {
    assertAria2RouteSource(targetLock.engines.aria2c, target);
  }

  for (const engine of engines) {
    const name = `${engine}-${target}${suffix}`;
    const expected = targetLock.engines?.[engine]?.sha256;
    const actual = sha256(path.join(root, name));
    if (!expected || actual !== expected) {
      throw new Error(`Checksum mismatch for ${name}. Expected ${expected || 'missing lock'}, got ${actual}.`);
    }
  }

  for (const [runtimeDir, expected] of Object.entries(targetLock.runtimeTrees || {})) {
    const runtime = path.join(root, runtimeDir);
    if (!fs.existsSync(runtime)) {
      throw new Error(`Missing locked runtime directory ${runtimeDir} for ${target}.`);
    }
    const actual = treeDigest(runtime);
    if (actual.files !== expected.files || actual.sha256 !== expected.sha256) {
      throw new Error(`Runtime checksum mismatch for ${runtimeDir}.`);
    }
  }
}

fs.mkdirSync(outputRoot, { recursive: true, mode: 0o700 });
const temporaryRoot = fs.mkdtempSync(path.join(outputRoot, `.staging-${target}-${process.pid}-`));
const temporaryDestination = path.join(temporaryRoot, target);

try {
  fs.mkdirSync(temporaryDestination, { recursive: true, mode: 0o700 });

  if (targetLock) {
    for (const name of expectedNames) {
      fs.copyFileSync(path.join(source, name), path.join(temporaryDestination, name));
    }
    for (const runtimeDir of Object.keys(targetLock.runtimeTrees || {})) {
      fs.cpSync(path.join(source, runtimeDir), path.join(temporaryDestination, runtimeDir), {
        recursive: true,
        dereference: false,
        preserveTimestamps: true,
      });
    }
  } else {
    // Provisioning owns the complete file set, including notices and other
    // support files. The staged manifest rejects missing or extra bytes.
    for (const file of collectRegularFiles(source)) {
      const stagedFile = path.join(temporaryDestination, path.relative(source, file));
      fs.mkdirSync(path.dirname(stagedFile), { recursive: true });
      fs.copyFileSync(file, stagedFile);
    }
  }
  if (!isWindowsTarget) {
    for (const name of expectedNames) {
      fs.chmodSync(path.join(temporaryDestination, name), 0o755);
    }
  }
  // The shared source can be replaced while we copy it. Verify the bytes we will publish.
  verifyStagedPayload(temporaryDestination);
  await promoteDirectory(temporaryDestination, destination);
} finally {
  await removePathWithRetry(temporaryRoot);
}

console.log(`Staged Firelink engines for ${target} from ${source} into ${destination}`);
