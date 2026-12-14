import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import {
  generateUpdaterManifest,
  releaseHistory,
  parseMinisignPublicKey,
  parseMinisignSignature,
  platformArtifactsForVersion,
  verifySignatureMatchesPubkey,
} from './release-updater-manifest.js';

function createSyntheticMinisignPair(keyIdBytes = Buffer.from('1122334455667788', 'hex')) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  const rawPubkey = spkiDer.subarray(spkiDer.length - 32);

  const pubPayload = Buffer.concat([Buffer.from('Ed', 'ascii'), keyIdBytes, rawPubkey]);
  const pubText = `untrusted comment: minisign public key\n${pubPayload.toString('base64')}\n`;
  const pubkeyBase64 = Buffer.from(pubText, 'utf8').toString('base64');

  const signContent = (payloadBytes, comment = 'timestamp:1700000000\tfile:test') => {
    const prehashed = crypto.createHash('blake2b512').update(payloadBytes).digest();
    const fileSig = crypto.sign(null, prehashed, privateKey);
    const sigPayload = Buffer.concat([Buffer.from('ED', 'ascii'), keyIdBytes, fileSig]);
    const globalSig = crypto.sign(
      null,
      Buffer.concat([fileSig, Buffer.from(comment, 'utf8')]),
      privateKey,
    );
    return [
      'untrusted comment: signature from tauri secret key',
      sigPayload.toString('base64'),
      `trusted comment: ${comment}`,
      globalSig.toString('base64'),
    ].join('\n');
  };

  return { pubkeyBase64, signContent };
}

test('parseMinisignPublicKey validates format and rejects malformed keys', () => {
  const { pubkeyBase64 } = createSyntheticMinisignPair();
  const parsed = parseMinisignPublicKey(pubkeyBase64);
  assert.equal(parsed.rawPubkey.length, 32);
  assert.equal(parsed.keyId.length, 8);

  assert.throws(() => parseMinisignPublicKey(''), /empty/);
  assert.throws(
    () => parseMinisignPublicKey(Buffer.from('bad key').toString('base64')),
    /minisign comment\/payload format/,
  );
});

test('verifySignatureMatchesPubkey accepts valid signatures and rejects tampered or mismatched keys', () => {
  const pairA = createSyntheticMinisignPair(Buffer.from('0102030405060708', 'hex'));
  const pairB = createSyntheticMinisignPair(Buffer.from('8877665544332211', 'hex'));

  const sig = pairA.signContent(Buffer.from('hello firelink'));
  const parsed = verifySignatureMatchesPubkey(sig, pairA.pubkeyBase64, 'test.sig', Buffer.from('hello firelink'));
  assert.equal(parsed.normalizedText, sig);

  assert.throws(
    () => verifySignatureMatchesPubkey(sig, pairA.pubkeyBase64, 'test.sig', Buffer.from('tampered')),
    /failed Ed25519 payload signature verification/,
  );

  // Also accept base64-wrapped .sig format
  const b64Sig = Buffer.from(sig, 'utf8').toString('base64');
  const parsedB64 = parseMinisignSignature(b64Sig, 'test.b64.sig');
  assert.equal(parsedB64.trustedComment, parsed.trustedComment);

  // Mismatched key ID
  assert.throws(
    () => verifySignatureMatchesPubkey(sig, pairB.pubkeyBase64, 'test.sig'),
    /does not match updater public key ID/,
  );

  // Tampered trusted comment breaks Ed25519 global signature
  const tampered = sig.replace('file:test', 'file:evil');
  assert.throws(
    () => verifySignatureMatchesPubkey(tampered, pairA.pubkeyBase64, 'test.sig'),
    /failed Ed25519 global signature verification/,
  );
});

test('generateUpdaterManifest writes valid Tauri v2 latest.json for all 3 self-update platforms', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-manifest-test-'));
  try {
    const assetsDir = path.join(tempDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    const notesPath = path.join(tempDir, 'notes.md');
    fs.writeFileSync(notesPath, 'Release notes for 1.5.4\n', 'utf8');

    const { pubkeyBase64, signContent } = createSyntheticMinisignPair();
    const targets = platformArtifactsForVersion('v1.5.4');

    for (const { asset, sig } of Object.values(targets)) {
      const data = Buffer.from(`payload:${asset}`);
      fs.writeFileSync(path.join(assetsDir, asset), data);
      fs.writeFileSync(path.join(assetsDir, sig), signContent(data, `file:${asset}\tversion:1.5.4`));
    }

    const outputPath = path.join(assetsDir, 'latest.json');
    const changelogFile = path.join(tempDir, 'CHANGELOG.md');
    fs.writeFileSync(changelogFile, '## [1.5.4]\nLatest\n## [1.5.3]\nFix\n## [1.5.2]\n' + 'x'.repeat(2 * 1024 * 1024));
    const manifest = generateUpdaterManifest({
      changelogFile,
      version: 'v1.5.4',
      assetsDir,
      notesFile: notesPath,
      outputPath,
      pubkey: pubkeyBase64,
      pubDate: '2026-12-06T00:00:00Z',
    });

    assert.equal(manifest.version, '1.5.4');
    assert.deepEqual(manifest.history, { '1.5.3': 'Fix' });
    assert.equal(manifest.notes, 'Release notes for 1.5.4');
    assert.equal(manifest.pub_date, '2026-12-06T00:00:00Z');
    assert.deepEqual(Object.keys(manifest.platforms).sort(), [
      'darwin-aarch64',
      'linux-x86_64',
      'windows-x86_64',
    ]);
    assert.equal(
      manifest.platforms['darwin-aarch64'].url,
      'https://github.com/nimbold/Firelink/releases/download/v1.5.4/Firelink_1.5.4_macOS-ARM64.app.tar.gz',
    );
    assert.equal(
      manifest.platforms['windows-x86_64'].url,
      'https://github.com/nimbold/Firelink/releases/download/v1.5.4/Firelink_1.5.4_Windows-x64-setup.exe',
    );
    assert.equal(
      manifest.platforms['linux-x86_64'].url,
      'https://github.com/nimbold/Firelink/releases/download/v1.5.4/Firelink-1.5.4-x86_64.AppImage',
    );

    const windows = manifest.platforms['windows-x86_64'];
    assert.ok(Buffer.from(windows.signature, 'base64').toString('utf8').startsWith('untrusted comment:'));
    const macSig = path.join(assetsDir, targets['darwin-aarch64'].sig);
    const original = fs.readFileSync(macSig);
    const macPayload = fs.readFileSync(path.join(assetsDir, targets['darwin-aarch64'].asset));
    fs.writeFileSync(macSig, signContent(macPayload, 'version:1.5.3'));
    assert.throws(() => generateUpdaterManifest({ version: '1.5.4', assetsDir, outputPath, pubkey: pubkeyBase64 }),
      /must have a prehashed signature for version 1.5.4/);
    fs.writeFileSync(macSig, original);

    // Missing file fails cleanly
    const linuxSigPath = path.join(assetsDir, targets['linux-x86_64'].sig);
    const linuxSigBackup = fs.readFileSync(linuxSigPath);
    fs.rmSync(linuxSigPath);
    assert.throws(
      () =>
        generateUpdaterManifest({
          version: '1.5.4',
          assetsDir,
          notesFile: notesPath,
          outputPath,
          pubkey: pubkeyBase64,
        }),
      /Missing updater signature for linux-x86_64/,
    );
    fs.writeFileSync(linuxSigPath, linuxSigBackup);

    // Tampered payload file fails verification
    fs.writeFileSync(path.join(assetsDir, targets['windows-x86_64'].asset), Buffer.from('tampered-exe'));
    assert.throws(
      () =>
        generateUpdaterManifest({
          version: '1.5.4',
          assetsDir,
          notesFile: notesPath,
          outputPath,
          pubkey: pubkeyBase64,
        }),
      /failed Ed25519 payload signature verification/,
    );

    // --verify-file CLI validates SHA256SUMS + SHA256SUMS.sig
    const sumsPath = path.join(assetsDir, 'SHA256SUMS');
    const sumsBytes = Buffer.from('deadbeef  Firelink_1.5.4_Linux-x64.deb\n', 'utf8');
    fs.writeFileSync(sumsPath, sumsBytes);
    fs.writeFileSync(`${sumsPath}.sig`, Buffer.from(signContent(sumsBytes, 'file:SHA256SUMS\tversion:1.5.4')).toString('base64'));
    execFileSync(process.execPath, [
      path.join(import.meta.dirname, 'release-updater-manifest.js'),
      '--verify-file',
      sumsPath,
      '--version',
      '1.5.4',
      '--pubkey',
      pubkeyBase64,
    ]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('history starts below the requested release and skips preview sections', () => {
  const log = ['Unreleased', '1.8.0', '1.7.1', '1.7.0', '1.7.0-beta', '1.6.7']
    .map(tag => '## [' + tag + '] - date\r\n### Changes\r\n- ' + tag).join('\r\n');
  assert.deepEqual(releaseHistory(log, '1.7.1'), {
    '1.7.0': '### Changes\r\n- 1.7.0',
    '1.6.7': '### Changes\r\n- 1.6.7',
  });
  assert.deepEqual(releaseHistory(log, '1.9.0'), {});
});
