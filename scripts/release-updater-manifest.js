#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const defaultTauriConfigPath = path.join(repoRoot, 'src-tauri', 'tauri.conf.json');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

/**
 * Parses a Tauri/minisign public key (base64-encoded 2-line minisign pubkey).
 * Returns { keyId: Buffer(8), rawPubkey: Buffer(32), keyObject: KeyObject }.
 */
export function parseMinisignPublicKey(pubkeyBase64) {
  const trimmed = String(pubkeyBase64 || '').trim();
  if (!trimmed) {
    throw new Error('Updater public key is empty.');
  }

  let decoded;
  try {
    decoded = Buffer.from(trimmed, 'base64').toString('utf8');
  } catch (error) {
    throw new Error(`Updater public key is not valid base64: ${error.message}`);
  }

  const lines = decoded
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  if (lines.length < 2 || !lines[0].startsWith('untrusted comment:')) {
    throw new Error('Updater public key does not have the expected minisign comment/payload format.');
  }

  const keyBytes = Buffer.from(lines[1], 'base64');
  if (keyBytes.length !== 42) {
    throw new Error(`Updater public key payload must be 42 bytes, got ${keyBytes.length}.`);
  }

  const alg = keyBytes.subarray(0, 2).toString('ascii');
  if (alg !== 'Ed') {
    throw new Error(`Unsupported minisign public key algorithm: ${alg}`);
  }

  const keyId = keyBytes.subarray(2, 10);
  const rawPubkey = keyBytes.subarray(10, 42);
  const spki = Buffer.concat([ED25519_SPKI_PREFIX, rawPubkey]);
  const keyObject = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });

  return { keyId, rawPubkey, keyObject };
}

/**
 * Parses a Tauri `.sig` file (either raw 4-line minisign text or base64-encoded 4-line minisign text).
 * Returns { keyId: Buffer(8), signature: Buffer(64), trustedComment: string, globalSignature: Buffer(64), normalizedText: string }.
 */
export function parseMinisignSignature(sigContent, label = 'signature') {
  const trimmed = String(sigContent || '').trim();
  if (!trimmed) {
    throw new Error(`${label} is empty.`);
  }

  let text = trimmed;
  if (!text.startsWith('untrusted comment:')) {
    const maybeDecoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
    if (maybeDecoded.startsWith('untrusted comment:')) {
      text = maybeDecoded;
    }
  }

  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  if (
    lines.length < 4
    || !lines[0].startsWith('untrusted comment:')
    || !lines[2].startsWith('trusted comment:')
  ) {
    throw new Error(`${label} is not a valid 4-line minisign signature.`);
  }

  const sigPayload = Buffer.from(lines[1], 'base64');
  if (sigPayload.length !== 74) {
    throw new Error(`${label} signature payload must be 74 bytes, got ${sigPayload.length}.`);
  }

  const alg = sigPayload.subarray(0, 2).toString('ascii');
  if (alg !== 'ED' && alg !== 'Ed') {
    throw new Error(`${label} has unsupported minisign signature algorithm: ${alg}`);
  }

  const keyId = sigPayload.subarray(2, 10);
  const signature = sigPayload.subarray(10, 74);
  const trustedComment = lines[2].slice('trusted comment:'.length).trimStart();
  const globalSignature = Buffer.from(lines[3], 'base64');
  if (globalSignature.length !== 64) {
    throw new Error(`${label} global signature must be 64 bytes, got ${globalSignature.length}.`);
  }

  return {
    alg,
    keyId,
    signature,
    trustedComment,
    globalSignature,
    normalizedText: trimmed,
  };
}

/**
 * Verifies that a parsed minisign signature matches the given public key (key ID,
 * Ed25519 global signature, and when `payloadBytes` is provided, the payload signature itself).
 */
export function verifySignatureMatchesPubkey(
  sigContent,
  pubkeyBase64,
  label = 'signature',
  payloadBytes = undefined,
) {
  const pub = parseMinisignPublicKey(pubkeyBase64);
  const sig = parseMinisignSignature(sigContent, label);

  if (!pub.keyId.equals(sig.keyId)) {
    throw new Error(
      `${label} key ID (${sig.keyId.toString('hex')}) does not match updater public key ID (${pub.keyId.toString('hex')}).`,
    );
  }

  if (payloadBytes !== undefined) {
    const signedPayload = sig.alg === 'ED'
      ? crypto.createHash('blake2b512').update(payloadBytes).digest()
      : payloadBytes;
    const payloadOk = crypto.verify(null, signedPayload, pub.keyObject, sig.signature);
    if (!payloadOk) {
      throw new Error(`${label} failed Ed25519 payload signature verification against the configured updater public key.`);
    }
  }

  const signedGlobalData = Buffer.concat([
    sig.signature,
    Buffer.from(sig.trustedComment, 'utf8'),
  ]);

  const ok = crypto.verify(null, signedGlobalData, pub.keyObject, sig.globalSignature);
  if (!ok) {
    throw new Error(`${label} failed Ed25519 global signature verification against the configured updater public key.`);
  }

  return sig;
}

export function readPubkeyFromConfig(configPath = defaultTauriConfigPath) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  return String(config?.plugins?.updater?.pubkey ?? '').trim();
}

export function verifySigningKeyMatchesConfig({
  configPath = defaultTauriConfigPath,
  pubkeyOverride,
} = {}) {
  const pubkey = (pubkeyOverride ?? readPubkeyFromConfig(configPath)).trim();
  parseMinisignPublicKey(pubkey);

  if (!process.env.TAURI_SIGNING_PRIVATE_KEY && !process.env.TAURI_SIGNING_PRIVATE_KEY_PATH) {
    throw new Error('TAURI_SIGNING_PRIVATE_KEY or TAURI_SIGNING_PRIVATE_KEY_PATH must be set.');
  }

  const tauriCli = path.join(repoRoot, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-updater-keycheck-'));
  try {
    const probeFile = path.join(tempDir, 'probe.bin');
    fs.writeFileSync(probeFile, 'firelink-updater-key-verification\n', 'utf8');
    const result = spawnSync(process.execPath, [tauriCli, 'signer', 'sign', probeFile], {
      cwd: repoRoot,
      env: process.env,
      encoding: 'utf8',
    });
    if (result.error) {
      throw new Error(`Failed to run tauri signer sign: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(
        `tauri signer sign failed (exit ${result.status}): ${result.stderr || result.stdout || ''}`.trim(),
      );
    }
    const sigPath = `${probeFile}.sig`;
    if (!fs.existsSync(sigPath)) {
      throw new Error(`Expected signature file at ${sigPath}`);
    }
    const sigContent = fs.readFileSync(sigPath, 'utf8');
    const probeBytes = fs.readFileSync(probeFile);
    verifySignatureMatchesPubkey(sigContent, pubkey, 'probe.bin.sig', probeBytes);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function stableVersion(version) {
  const cleanVersion = String(version || '').trim().replace(/^v/, '');
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(cleanVersion)) {
    throw new Error('Updater artifacts require a stable major.minor.patch release version.');
  }
  return cleanVersion;
}

function requireSignedVersion(signature, version, label) {
  const versions = signature.trustedComment.split('\t')
    .filter(field => field.startsWith('version:'))
    .map(field => field.slice('version:'.length));
  if (versions.length !== 1 || versions[0] !== version || signature.alg !== 'ED') {
    throw new Error(`${label} must have a prehashed signature for version ${version}.`);
  }
}

export function platformArtifactsForVersion(version) {
  const cleanVersion = stableVersion(version);

  return {
    'darwin-aarch64': {
      asset: `Firelink_${cleanVersion}_macOS-ARM64.app.tar.gz`,
      sig: `Firelink_${cleanVersion}_macOS-ARM64.app.tar.gz.sig`,
    },
    'windows-x86_64': {
      asset: `Firelink_${cleanVersion}_Windows-x64-setup.exe`,
      sig: `Firelink_${cleanVersion}_Windows-x64-setup.exe.sig`,
    },
    'linux-x86_64': {
      asset: `Firelink-${cleanVersion}-x86_64.AppImage`,
      sig: `Firelink-${cleanVersion}-x86_64.AppImage.sig`,
    },
  };
}

// Keep notes compatible with older clients. History is optional display data.
export function releaseHistory(changelog, version) {
  const sections = changelog.split(/^## \[([^\]]+)\][^\n]*$/m);
  const history = {};
  let found = false;
  for (let i = 1; i < sections.length; i += 2) {
    const tag = sections[i];
    if (tag === version) {
      found = true;
    } else if (found && /^\d+\.\d+\.\d+$/.test(tag) && sections[i + 1].trim()) {
      history[tag] = sections[i + 1].trim();
      if (Object.keys(history).length === 29) break;
    }
  }
  return history;
}

export function generateUpdaterManifest({
  version,
  assetsDir,
  notesFile,
  changelogFile,
  outputPath,
  pubkey,
  pubDate = new Date().toISOString(),
  repository = 'nimbold/Firelink',
}) {
  const cleanVersion = stableVersion(version);
  if (!assetsDir || !outputPath) {
    throw new Error('assets-dir and output are required to generate latest.json.');
  }

  const notes = notesFile
    ? fs.readFileSync(notesFile, 'utf8').trim()
    : '';

  const expectedPubkey = pubkey ? pubkey.trim() : '';
  if (expectedPubkey) {
    parseMinisignPublicKey(expectedPubkey);
  }

  const targets = platformArtifactsForVersion(cleanVersion);
  const platforms = {};

  for (const [platformKey, files] of Object.entries(targets)) {
    const assetPath = path.join(assetsDir, files.asset);
    const sigPath = path.join(assetsDir, files.sig);

    if (!fs.existsSync(assetPath) || !fs.statSync(assetPath).isFile() || fs.statSync(assetPath).size === 0) {
      throw new Error(`Missing or empty updater payload for ${platformKey}: ${assetPath}`);
    }
    if (!fs.existsSync(sigPath) || !fs.statSync(sigPath).isFile()) {
      throw new Error(`Missing updater signature for ${platformKey}: ${sigPath}`);
    }

    const sigRaw = fs.readFileSync(sigPath, 'utf8');
    if (fs.statSync(assetPath).size > 512 * 1024 * 1024) {
      throw new Error(`Updater payload exceeds the client size limit: ${assetPath}`);
    }
    const payloadBytes = expectedPubkey ? fs.readFileSync(assetPath) : undefined;
    const parsedSig = expectedPubkey
      ? verifySignatureMatchesPubkey(sigRaw, expectedPubkey, files.sig, payloadBytes)
      : parseMinisignSignature(sigRaw, files.sig);

    requireSignedVersion(parsedSig, cleanVersion, files.sig);
    const signature = parsedSig.normalizedText.startsWith('untrusted comment:')
      ? Buffer.from(parsedSig.normalizedText, 'utf8').toString('base64')
      : parsedSig.normalizedText;
    platforms[platformKey] = {
      signature,
      url: `https://github.com/${repository}/releases/download/v${cleanVersion}/${files.asset}`,
    };
  }

  const manifest = {
    version: cleanVersion,
    notes,
    ...(changelogFile && {
      history: releaseHistory(fs.readFileSync(changelogFile, 'utf8'), cleanVersion),
    }),
    pub_date: pubDate,
    platforms,
  };

  let json = `${JSON.stringify(manifest, null, 2)}\n`;
  // Optional notes must never prevent publication of a valid update.
  const previous = Object.keys(manifest.history ?? {});
  while (previous.length && Buffer.byteLength(json, 'utf8') > 2 * 1024 * 1024) {
    delete manifest.history[previous.pop()];
    json = `${JSON.stringify(manifest, null, 2)}\n`;
  }
  if (Buffer.byteLength(json, 'utf8') > 2 * 1024 * 1024) {
    throw new Error('Update manifest exceeds the client size limit.');
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, json, 'utf8');
  return manifest;
}

function main() {
  if (hasFlag('--verify-key')) {
    const configPath = argValue('--config') || defaultTauriConfigPath;
    const pubkeyOverride = argValue('--pubkey');
    verifySigningKeyMatchesConfig({ configPath, pubkeyOverride });
    console.log('[OK] Updater signing private key matches configured public key.');
    return;
  }

  if (hasFlag('--verify-file')) {
    const filePath = argValue('--verify-file');
    if (!filePath) {
      throw new Error('Pass --verify-file <path>.');
    }
    const sigPath = argValue('--sig') || `${filePath}.sig`;
    const configPath = argValue('--config') || defaultTauriConfigPath;
    const pubkey = (argValue('--pubkey') ?? readPubkeyFromConfig(configPath)).trim();
    const payloadBytes = fs.readFileSync(filePath);
    const sigContent = fs.readFileSync(sigPath, 'utf8');
    const label = path.basename(sigPath);
    const signature = verifySignatureMatchesPubkey(sigContent, pubkey, label, payloadBytes);
    const version = argValue('--version');
    if (version !== undefined) {
      requireSignedVersion(signature, stableVersion(version), label);
    }
    console.log(`[OK] Verified ${sigPath} against ${path.basename(filePath)}.`);
    return;
  }

  if (hasFlag('--generate')) {
    const version = argValue('--version');
    const assetsDir = argValue('--assets-dir');
    const notesFile = argValue('--notes-file');
    const outputPath = argValue('--output');
    const pubDate = argValue('--pub-date') || new Date().toISOString();
    const configPath = argValue('--config') || defaultTauriConfigPath;
    const structureOnly = hasFlag('--structure-only');

    if (!version || !assetsDir || !outputPath) {
      throw new Error('Pass --version <ver> --assets-dir <dir> --output <path>.');
    }

    const pubkey = structureOnly ? '' : (argValue('--pubkey') ?? readPubkeyFromConfig(configPath));
    if (!pubkey && !structureOnly) {
      throw new Error(
        `plugins.updater.pubkey in ${configPath} is empty. Generate a keypair with 'npx tauri signer generate' and commit the public key before publishing.`,
      );
    }

    const manifest = generateUpdaterManifest({
      version,
      assetsDir,
      notesFile,
      changelogFile: notesFile ? path.join(repoRoot, 'CHANGELOG.md') : undefined,
      outputPath,
      pubkey,
      pubDate,
    });
    console.log(
      `[OK] Generated ${outputPath} for v${manifest.version} (${Object.keys(manifest.platforms).join(', ')}).`,
    );
    return;
  }

  throw new Error('Pass --verify-key or --generate.');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(`[FAIL] ${error.message}`);
    process.exit(1);
  }
}
