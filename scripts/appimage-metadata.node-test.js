import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  appImageArchForTarget,
  appImageUpdateInformation,
  canonicalAppImageFilename,
  injectAppDirDesktopMetadata,
  parseZsyncHeader,
  upsertDesktopEntryKeys,
  validateAppImageVersion,
  verifyAppDirDesktopMetadata,
  verifyZsyncFile,
} from './appimage-metadata.js';

test('derives canonical filename and gh-releases-zsync update info for x86_64 AppImage', () => {
  assert.equal(appImageArchForTarget('x86_64-unknown-linux-gnu'), 'x86_64');
  assert.throws(() => appImageArchForTarget('aarch64-unknown-linux-gnu'), /Unsupported AppImage target/);
  assert.equal(canonicalAppImageFilename('1.6.2'), 'Firelink-1.6.2-x86_64.AppImage');
  assert.equal(
    appImageUpdateInformation(),
    'gh-releases-zsync|nimbold|Firelink|latest|Firelink-*-x86_64.AppImage.zsync',
  );
  assert.equal(
    appImageUpdateInformation({ repository: 'example/Firelink' }),
    'gh-releases-zsync|example|Firelink|latest|Firelink-*-x86_64.AppImage.zsync',
  );
  assert.throws(() => appImageUpdateInformation({ repository: '../Firelink' }), /Invalid GitHub repository/);
  assert.throws(() => appImageUpdateInformation({ repository: 'owner/..' }), /Invalid GitHub repository/);
  assert.throws(() => appImageUpdateInformation({ repository: 'owner/repo name' }), /Invalid GitHub repository/);
  assert.throws(() => validateAppImageVersion(''), /Invalid AppImage version/);
  assert.throws(() => validateAppImageVersion('1.6.2\nEvil=1'), /Invalid AppImage version/);
  assert.throws(() => validateAppImageVersion('../1.6.2'), /Invalid AppImage version/);
});

test('upsertDesktopEntryKeys inserts and updates only inside [Desktop Entry] and preserves actions', () => {
  const input = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Firelink',
    'X-AppImage-Version=0.0.1',
    'Categories=Network;',
    '',
    '[Desktop Action NewWindow]',
    'Name=New Window',
    'Exec=firelink --new-window',
    '',
  ].join('\n');

  const updated = upsertDesktopEntryKeys(input, [
    ['X-AppImage-Homepage', 'https://github.com/nimbold/Firelink'],
    ['X-AppImage-Name', 'Firelink'],
    ['X-AppImage-Version', '1.6.2'],
    ['X-AppImage-Arch', 'x86_64'],
    ['X-AppImage-UpdateURL', 'https://github.com/nimbold/Firelink'],
  ]);

  assert.equal(
    updated,
    [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Firelink',
      'X-AppImage-Version=1.6.2',
      'Categories=Network;',
      'X-AppImage-Homepage=https://github.com/nimbold/Firelink',
      'X-AppImage-Name=Firelink',
      'X-AppImage-Arch=x86_64',
      'X-AppImage-UpdateURL=https://github.com/nimbold/Firelink',
      '',
      '[Desktop Action NewWindow]',
      'Name=New Window',
      'Exec=firelink --new-window',
      '',
    ].join('\n'),
  );

  // Deduplicates repeated keys if run on a dirty file.
  const deduped = upsertDesktopEntryKeys(
    '[Desktop Entry]\nX-AppImage-Version=1\nX-AppImage-Version=2\n',
    [['X-AppImage-Version', '3']],
  );
  assert.equal(deduped, '[Desktop Entry]\nX-AppImage-Version=3\n');

  assert.throws(() => upsertDesktopEntryKeys('[Other]\nKey=Val\n', []), /missing a \[Desktop Entry\]/);
});

test('injectAppDirDesktopMetadata updates both symlinked and copied desktop entries and rejects escapes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-appdir-meta-'));
  try {
    const appDir = path.join(root, 'Firelink.AppDir');
    const appsDir = path.join(appDir, 'usr', 'share', 'applications');
    fs.mkdirSync(appsDir, { recursive: true });
    const targetDesktop = path.join(appsDir, 'Firelink.desktop');
    fs.writeFileSync(targetDesktop, '[Desktop Entry]\nName=Firelink\nCategories=Network;\n');
    fs.symlinkSync('usr/share/applications/Firelink.desktop', path.join(appDir, 'Firelink.desktop'));

    const updated = injectAppDirDesktopMetadata(appDir, '1.6.2');
    assert.equal(updated.length, 1);
    verifyAppDirDesktopMetadata(appDir, '1.6.2');
    assert.throws(() => verifyAppDirDesktopMetadata(appDir, '1.6.3'), /X-AppImage-Version/);

    // Replace symlink with a separate copy to verify both files get updated.
    fs.unlinkSync(path.join(appDir, 'Firelink.desktop'));
    fs.writeFileSync(path.join(appDir, 'Firelink.desktop'), '[Desktop Entry]\nName=Firelink\n');
    const updatedCopies = injectAppDirDesktopMetadata(appDir, '1.6.3');
    assert.equal(updatedCopies.length, 2);
    verifyAppDirDesktopMetadata(appDir, '1.6.3');

    // Reject a desktop symlink escaping AppDir.
    const outside = path.join(root, 'outside.desktop');
    fs.writeFileSync(outside, '[Desktop Entry]\nName=Outside\n');
    fs.symlinkSync(outside, path.join(appDir, 'escape.desktop'));
    assert.throws(() => injectAppDirDesktopMetadata(appDir, '1.6.4'), /escapes AppDir/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('verifyZsyncFile validates UTF-8 header before binary checksums against the AppImage', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-zsync-'));
  try {
    const appImageName = 'Firelink-1.6.2-x86_64.AppImage';
    const appImagePath = path.join(root, appImageName);
    const payload = Buffer.alloc(2049); // Partial last block still needs a complete record.
    fs.writeFileSync(appImagePath, payload);
    const sha1 = crypto.createHash('sha1').update(payload).digest('hex');

    const makeZsync = ({ filename = appImageName, url = appImageName, length = payload.length, hash = sha1, blocksize = 2048, lengths = '2,3,5', eol = '\n' } = {}) => {
      const header = [
        'zsync: 0.6.2',
        `Filename: ${filename}`,
        'MTime: Fri, 18 Dec 2026 07:00:00 +0000',
        `Blocksize: ${blocksize}`,
        `Length: ${length}`,
        `Hash-Lengths: ${lengths}`,
        `URL: ${url}`,
        `SHA-1: ${hash}`,
        '',
        '',
      ].join(eol);
      // Append non-UTF-8 bytes after the blank line like real zsyncmake output.
      return Buffer.concat([Buffer.from(header, 'utf8'), Buffer.alloc(16, 0xff)]);
    };

    const zsyncPath = `${appImagePath}.zsync`;
    fs.writeFileSync(zsyncPath, makeZsync());
    const headers = verifyZsyncFile(zsyncPath, appImagePath);
    assert.equal(headers.get('Filename'), appImageName);
    assert.equal(headers.get('URL'), appImageName);

    for (const eol of ['\n', '\r\n']) {
      const complete = makeZsync({ eol });
      fs.writeFileSync(zsyncPath, complete);
      verifyZsyncFile(zsyncPath, appImagePath);
      for (const broken of [complete.subarray(0, -16), complete.subarray(0, -1), Buffer.concat([complete, Buffer.alloc(1)])]) {
        fs.writeFileSync(zsyncPath, broken);
        assert.throws(() => verifyZsyncFile(zsyncPath, appImagePath), /block checksum/);
      }
    }
    for (const blocksize of [0, 2047, '2048junk', 2 ** 32]) {
      fs.writeFileSync(zsyncPath, makeZsync({ blocksize }));
      assert.throws(() => verifyZsyncFile(zsyncPath, appImagePath), /Blocksize/);
    }
    for (const lengths of ['3,3,5', '2,5,3', '2,3,2', '1,4,17', '2,3,5,1']) {
      fs.writeFileSync(zsyncPath, makeZsync({ lengths }));
      assert.throws(() => verifyZsyncFile(zsyncPath, appImagePath), /Hash-Lengths/);
    }

    fs.writeFileSync(zsyncPath, makeZsync({ url: 'Firelink_1.6.2_amd64.AppImage' }));
    assert.throws(() => verifyZsyncFile(zsyncPath, appImagePath), /zsync URL mismatch/);

    fs.writeFileSync(zsyncPath, makeZsync({ filename: 'Firelink_1.6.2_amd64.AppImage' }));
    assert.throws(() => verifyZsyncFile(zsyncPath, appImagePath), /zsync Filename mismatch/);

    fs.writeFileSync(zsyncPath, makeZsync({ length: payload.length + 1 }));
    assert.throws(() => verifyZsyncFile(zsyncPath, appImagePath), /zsync Length mismatch/);

    fs.writeFileSync(zsyncPath, makeZsync({ hash: '0'.repeat(40) }));
    assert.throws(() => verifyZsyncFile(zsyncPath, appImagePath), /zsync SHA-1 mismatch/);

    assert.throws(() => parseZsyncHeader(Buffer.alloc(0)), /empty/);
    assert.throws(() => parseZsyncHeader(Buffer.from('zsync: 0.6.2\n')), /header terminator/);

    // CRLF header terminator must win over an accidental LF-LF sequence inside binary checksums.
    const crlfBuf = Buffer.concat([
      Buffer.from('zsync: 0.6.2\r\nFilename: app.AppImage\r\n\r\n', 'utf8'),
      Buffer.from([0x01, 0x0a, 0x0a, 0xff]),
    ]);
    assert.equal(parseZsyncHeader(crlfBuf).get('Filename'), 'app.AppImage');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
