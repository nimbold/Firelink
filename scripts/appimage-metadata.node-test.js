import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  APPRUN_ENV_SANITIZER_MARKER,
  LINUX_DESKTOP_CATEGORIES,
  appImageArchForTarget,
  appImageUpdateInformation,
  canonicalAppImageFilename,
  injectAppDirAppRunSanitizer,
  injectAppDirDesktopMetadata,
  parseZsyncHeader,
  sanitizeAppRunScript,
  upsertDesktopEntryKeys,
  validateAppImageVersion,
  verifyAppDirAppRunSanitizer,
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
  assert.throws(
    () => upsertDesktopEntryKeys('[Desktop Entry]\nName=Firelink\n\n[Desktop Entry]\nName=Shadow\n', []),
    /duplicate \[Desktop Entry\]/,
  );
});

test('injectAppDirDesktopMetadata updates both symlinked and copied desktop entries and rejects escapes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-appdir-meta-'));
  try {
    const appDir = path.join(root, 'Firelink.AppDir');
    const appsDir = path.join(appDir, 'usr', 'share', 'applications');
    fs.mkdirSync(appsDir, { recursive: true });
    const targetDesktop = path.join(appsDir, 'Firelink.desktop');
    fs.writeFileSync(targetDesktop, `[Desktop Entry]\nName=Firelink\nCategories=${LINUX_DESKTOP_CATEGORIES}\n`);
    fs.symlinkSync('usr/share/applications/Firelink.desktop', path.join(appDir, 'Firelink.desktop'));

    const updated = injectAppDirDesktopMetadata(appDir, '1.6.2');
    assert.equal(updated.length, 1);
    verifyAppDirDesktopMetadata(appDir, '1.6.2');
    assert.throws(() => verifyAppDirDesktopMetadata(appDir, '1.6.3'), /X-AppImage-Version/);

    // Replace symlink with a separate copy to verify both files get updated and missing/empty Categories fail.
    fs.unlinkSync(path.join(appDir, 'Firelink.desktop'));
    fs.writeFileSync(path.join(appDir, 'Firelink.desktop'), '[Desktop Entry]\nName=Firelink\nCategories=\n');
    const updatedCopies = injectAppDirDesktopMetadata(appDir, '1.6.3');
    assert.equal(updatedCopies.length, 2);
    assert.throws(() => verifyAppDirDesktopMetadata(appDir, '1.6.3'), /Categories/);

    fs.writeFileSync(
      path.join(appDir, 'Firelink.desktop'),
      `[Desktop Entry]\nName=Firelink\nCategories=${LINUX_DESKTOP_CATEGORIES}\n`,
    );
    injectAppDirDesktopMetadata(appDir, '1.6.3');
    verifyAppDirDesktopMetadata(appDir, '1.6.3');
    assert.throws(
      () => verifyAppDirDesktopMetadata(appDir, '1.6.3', { categories: '' }),
      /Invalid expected desktop categories/,
    );
    assert.throws(
      () => verifyAppDirDesktopMetadata(appDir, '1.6.3', { categories: 'Network;FileTransfer' }),
      /Invalid expected desktop categories/,
    );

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

    const invalidUtf8 = Buffer.concat([Buffer.from('zsync: '), Buffer.from([0xff, 10, 10])]);
    assert.throws(() => parseZsyncHeader(invalidUtf8), /UTF-8/);
    assert.throws(() => parseZsyncHeader(Buffer.from('zsync: 0.6.2\nURL: a\nurl: b\n\n')), /Duplicate/);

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

test('sanitizeAppRunScript strips stale v1.6.0/v1.6.1 AppImage env vars before GTK hook and preserves user env', () => {
  const sampleAppRun = [
    '#! /usr/bin/env bash',
    '',
    '# autogenerated by linuxdeploy',
    '',
    '# make sure errors in sourced scripts will cause this script to stop',
    'set -e',
    '',
    'this_dir="$(readlink -f "$(dirname "$0")")"',
    '',
    'source "$this_dir"/apprun-hooks/"linuxdeploy-plugin-gtk.sh"',
    '',
    'exec "$this_dir"/AppRun.wrapped "$@"',
    '',
  ].join('\n');

  const patched = sanitizeAppRunScript(sampleAppRun);
  assert.ok(patched.includes(APPRUN_ENV_SANITIZER_MARKER));
  assert.equal(sanitizeAppRunScript(patched), patched);
  assert.throws(() => sanitizeAppRunScript('#!/bin/sh\nexec foo\n'), /this_dir|linuxdeploy GTK launcher/);
  assert.throws(
    () => sanitizeAppRunScript(sampleAppRun.replace('exec "$this_dir"/AppRun.wrapped "$@"', `${APPRUN_ENV_SANITIZER_MARKER}\nexec "$this_dir"/AppRun.wrapped "$@"`)),
    /unexpected or misplaced/,
  );
  assert.throws(
    () => sanitizeAppRunScript(patched.replace('source "$this_dir"/apprun-hooks/"linuxdeploy-plugin-gtk.sh"', 'exec "$this_dir"/AppRun.wrapped "$@"\nsource "$this_dir"/apprun-hooks/"linuxdeploy-plugin-gtk.sh"')),
    /before sourcing/,
  );
  assert.throws(
    () => sanitizeAppRunScript(patched.replace('export APPDIR="$this_dir"', 'export APPDIR=""')),
    /unexpected or misplaced/,
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-apprun-'));
  try {
    const appDir = path.join(root, 'Firelink.AppDir');
    const realAppDir = fs.realpathSync(root);
    const expectedAppDir = path.join(realAppDir, 'Firelink.AppDir');
    fs.mkdirSync(path.join(appDir, 'apprun-hooks'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'AppRun'), sampleAppRun, { mode: 0o755 });
    fs.writeFileSync(
      path.join(appDir, 'apprun-hooks', 'linuxdeploy-plugin-gtk.sh'),
      [
        'export APPDIR="${APPDIR:-"$(dirname "$(realpath "$0")")"}"',
        'export GTK_DATA_PREFIX="$APPDIR"',
        'export XDG_DATA_DIRS="$APPDIR/usr/share:/usr/share:${XDG_DATA_DIRS-}"',
        'export GDK_PIXBUF_MODULE_FILE="$APPDIR/usr/lib/gdk-pixbuf-2.0/2.10.0/loaders.cache"',
        '',
      ].join('\n'),
      { mode: 0o644 },
    );
    fs.writeFileSync(
      path.join(appDir, 'AppRun.wrapped'),
      [
        '#!/usr/bin/env bash',
        'printf "APPDIR=%s\\n" "${APPDIR-}"',
        'printf "APPIMAGE=%s\\n" "${APPIMAGE-}"',
        'printf "LD_LIBRARY_PATH=%s\\n" "${LD_LIBRARY_PATH-<unset>}"',
        'printf "PATH=%s\\n" "${PATH-}"',
        'printf "XDG_DATA_DIRS=%s\\n" "${XDG_DATA_DIRS-}"',
        'printf "GDK_PIXBUF_MODULE_FILE=%s\\n" "${GDK_PIXBUF_MODULE_FILE-}"',
        'printf "GI_TYPELIB_PATH=%s\\n" "${GI_TYPELIB_PATH-<unset>}"',
        'printf "GIO_MODULE_DIR=%s\\n" "${GIO_MODULE_DIR-<unset>}"',
        'printf "GST_PLUGIN_SCANNER=%s\\n" "${GST_PLUGIN_SCANNER-<unset>}"',
        'printf "WEBKIT_EXEC_PATH=%s\\n" "${WEBKIT_EXEC_PATH-<unset>}"',
        'printf "HOME=%s\\n" "${HOME-}"',
        'printf "ARGS=%s\\n" "$*"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    assert.throws(() => verifyAppDirAppRunSanitizer(appDir), /missing a valid stale AppImage environment sanitizer/);
    injectAppDirAppRunSanitizer(appDir);
    fs.chmodSync(path.join(appDir, 'AppRun'), 0o755);
    verifyAppDirAppRunSanitizer(appDir);

    const parseEnv = (stdout) => Object.fromEntries(
      stdout.trim().split('\n').map((line) => {
        const idx = line.indexOf('=');
        return [line.slice(0, idx), line.slice(idx + 1)];
      }),
    );

    // Scenario A: stale APPDIR not overwritten by runtime, plus custom user entries with spaces.
    const scenarioA = spawnSync('/usr/bin/env', ['bash', path.join(appDir, 'AppRun'), '--flag', 'value'], {
      encoding: 'utf8',
      env: {
        HOME: '/home/tester',
        TMPDIR: '/var/tmp',
        APPDIR: '/home/tester/Firelink-1.6.0.AppDir/',
        APPIMAGE: '/home/tester/Apps/Firelink.AppImage',
        LD_LIBRARY_PATH: '/tmp/.mount_FireliOLD/usr/lib:/var/tmp/.mount_FireliOLD/usr/lib:/home/tester/Firelink-1.6.0.AppDir/usr/lib:/opt/my [libs]',
        PATH: '/tmp/.mount_FireliOLD/usr/bin:/usr/bin:/bin',
        XDG_DATA_DIRS: '/tmp/.mount_FireliOLD/usr/share:/home/tester/Firelink-1.6.0.AppDir/usr/share:/usr/local/share',
        GDK_PIXBUF_MODULE_FILE: '/tmp/.mount_FireliOLD/usr/lib/gdk-pixbuf-2.0/loaders.cache',
        GI_TYPELIB_PATH: '/home/tester/Firelink-1.6.0.AppDir/usr/lib/girepository-1.0',
        GIO_MODULE_DIR: '/var/tmp/.mount_FireliOLD/usr/lib/gio/modules',
        GST_PLUGIN_SCANNER: '/tmp/.mount_FireliOLD/usr/libexec/gst-plugin-scanner',
        WEBKIT_EXEC_PATH: '/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1',
      },
    });
    assert.equal(scenarioA.status, 0, scenarioA.stderr);
    const envA = parseEnv(scenarioA.stdout);
    assert.equal(envA.APPDIR, expectedAppDir);
    assert.equal(envA.APPIMAGE, '/home/tester/Apps/Firelink.AppImage');
    assert.equal(envA.LD_LIBRARY_PATH, '/opt/my [libs]');
    assert.equal(envA.PATH, '/usr/bin:/bin');
    assert.equal(envA.XDG_DATA_DIRS, `${expectedAppDir}/usr/share:/usr/share:/usr/local/share`);
    assert.equal(envA.GDK_PIXBUF_MODULE_FILE, `${expectedAppDir}/usr/lib/gdk-pixbuf-2.0/2.10.0/loaders.cache`);
    assert.equal(envA.GI_TYPELIB_PATH, '<unset>');
    assert.equal(envA.GIO_MODULE_DIR, '<unset>');
    assert.equal(envA.GST_PLUGIN_SCANNER, '<unset>');
    assert.equal(envA.WEBKIT_EXEC_PATH, '/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1');
    assert.equal(envA.HOME, '/home/tester');
    assert.equal(envA.ARGS, '--flag value');

    // Scenario B: type2-runtime already overwrote APPDIR to the new bundle, leaving stale /tmp/.mount_* paths.
    const scenarioB = spawnSync('/usr/bin/env', ['bash', path.join(appDir, 'AppRun')], {
      encoding: 'utf8',
      env: {
        HOME: '/home/tester',
        APPDIR: expectedAppDir,
        APPIMAGE: '/home/tester/Apps/Firelink.AppImage',
        LD_LIBRARY_PATH: `/tmp/.mount_FireliOLD/usr/lib:${expectedAppDir}/usr/lib`,
        PATH: '/tmp/.mount_FireliOLD/usr/bin:/usr/bin:/bin',
        XDG_DATA_DIRS: '/tmp/.mount_FireliOLD/usr/share:/usr/share',
      },
    });
    assert.equal(scenarioB.status, 0, scenarioB.stderr);
    const envB = parseEnv(scenarioB.stdout);
    assert.equal(envB.APPDIR, expectedAppDir);
    assert.equal(envB.LD_LIBRARY_PATH, `${expectedAppDir}/usr/lib`);
    assert.equal(envB.PATH, '/usr/bin:/bin');
    assert.equal(envB.XDG_DATA_DIRS, `${expectedAppDir}/usr/share:/usr/share:/usr/share`);

    // Scenario C: APPIMAGE_EXTRACT_AND_RUN=1 restart where APPDIR was already updated,
    // plus sibling prefix directory, relative APPDIR/TMPDIR, and trailing empty segments.
    const scenarioC = spawnSync('/usr/bin/env', ['bash', path.join(appDir, 'AppRun')], {
      encoding: 'utf8',
      env: {
        HOME: '/home/tester',
        TMPDIR: 'relative-tmp',
        APPDIR: 'usr',
        APPIMAGE: '/home/tester/Apps/Firelink.AppImage',
        LD_LIBRARY_PATH: `:/tmp/appimage_extracted_OLD/usr/lib:/var/tmp/appimage_extracted_OLD/usr/lib:${expectedAppDir}2/usr/lib:usr/lib:${expectedAppDir}/usr/lib:`,
        PATH: '/tmp/appimage_extracted_OLD/usr/bin:/usr/bin:/bin',
        GDK_PIXBUF_MODULE_FILE: '/tmp/appimage_extracted_OLD/usr/lib/gdk-pixbuf-2.0/loaders.cache',
        GI_TYPELIB_PATH: '/tmp/appimage_extracted_OLD/usr/lib/girepository-1.0',
        GIO_MODULE_DIR: '/var/tmp/appimage_extracted_OLD/usr/lib/gio/modules',
        PYTHONHOME: '/tmp/appimage_extracted_OLD/usr',
      },
    });
    assert.equal(scenarioC.status, 0, scenarioC.stderr);
    const envC = parseEnv(scenarioC.stdout);
    assert.equal(envC.APPDIR, expectedAppDir);
    assert.equal(envC.LD_LIBRARY_PATH, `${expectedAppDir}2/usr/lib:usr/lib:${expectedAppDir}/usr/lib`);
    assert.equal(envC.PATH, '/usr/bin:/bin');
    assert.equal(envC.GDK_PIXBUF_MODULE_FILE, `${expectedAppDir}/usr/lib/gdk-pixbuf-2.0/2.10.0/loaders.cache`);
    assert.equal(envC.GI_TYPELIB_PATH, '<unset>');
    assert.equal(envC.GIO_MODULE_DIR, '<unset>');
    assert.equal(envC.PYTHONHOME ?? '<unset>', '<unset>');

    // Scenario D: all LD_LIBRARY_PATH entries are stale -> unset completely (never empty string).
    const scenarioD = spawnSync('/usr/bin/env', ['bash', path.join(appDir, 'AppRun')], {
      encoding: 'utf8',
      env: {
        HOME: '/home/tester',
        APPDIR: '/tmp/.mount_FireliOLD',
        APPIMAGE: '/home/tester/Apps/Firelink.AppImage',
        LD_LIBRARY_PATH: '/tmp/.mount_FireliOLD/usr/lib:/tmp/appimage_extracted_OLD/usr/lib',
        PATH: '/usr/bin:/bin',
      },
    });
    assert.equal(scenarioD.status, 0, scenarioD.stderr);
    const envD = parseEnv(scenarioD.stdout);
    assert.equal(envD.LD_LIBRARY_PATH, '<unset>');
    const mixed = spawnSync('/usr/bin/env', ['bash', path.join(appDir, 'AppRun')], {
      encoding: 'utf8',
      env: {
        APPDIR: expectedAppDir,
        PATH: '/usr/bin:/bin',
        LD_LIBRARY_PATH: '/opt/lib;/tmp/.mount_FireliOLD/lib::/usr/lib;',
        GI_TYPELIB_PATH: '/opt/with;semicolon:/tmp/.mount_FireliOLD/lib',
      },
    });
    assert.equal(mixed.status, 0, mixed.stderr);
    const clean = parseEnv(mixed.stdout);
    assert.equal(clean.LD_LIBRARY_PATH, '/opt/lib:/usr/lib');
    assert.equal(clean.GI_TYPELIB_PATH, '/opt/with;semicolon');

    // Verify that `this_dir` ignores poisoned PATH entries (e.g. an unmounting
    // v1.6.0/v1.6.1 AppImage mount) before the sanitizer runs.
    const poisonedBinDir = path.join(root, 'poisoned-bin');
    fs.mkdirSync(poisonedBinDir, { recursive: true });
    for (const cmd of ['dirname', 'readlink']) {
      fs.writeFileSync(
        path.join(poisonedBinDir, cmd),
        '#!/usr/bin/env bash\necho "poisoned binary should not run" >&2\nexit 99\n',
        { mode: 0o755 },
      );
    }
    const poisoned = spawnSync('/usr/bin/env', ['bash', path.join(appDir, 'AppRun')], {
      encoding: 'utf8',
      env: {
        HOME: '/home/tester',
        APPDIR: '/tmp/.mount_FireliOLD',
        APPIMAGE: '/home/tester/Apps/Firelink.AppImage',
        LD_LIBRARY_PATH: '/tmp/.mount_FireliOLD/usr/lib:/opt/user/lib',
        PATH: `${poisonedBinDir}:/tmp/.mount_FireliOLD/usr/bin:/usr/bin:/bin`,
      },
    });
    assert.equal(poisoned.status, 0, poisoned.stderr);
    const poisonedEnv = parseEnv(poisoned.stdout);
    assert.equal(poisonedEnv.APPDIR, expectedAppDir);
    assert.equal(poisonedEnv.LD_LIBRARY_PATH, '/opt/user/lib');
    assert.equal(poisonedEnv.PATH, `${poisonedBinDir}:/usr/bin:/bin`);

    // Verify via bash check that verifyAppDirAppRunSanitizer rejects tampered/duplicate markers
    // and unhardened `this_dir` lines.
    fs.writeFileSync(path.join(appDir, 'AppRun'), patched.replace('export APPDIR="$this_dir"', 'export APPDIR="tampered"'), { mode: 0o755 });
    assert.throws(() => verifyAppDirAppRunSanitizer(appDir), /missing a valid stale AppImage environment sanitizer/);
    fs.writeFileSync(
      path.join(appDir, 'AppRun'),
      patched.replace(
        'this_dir="$(LD_LIBRARY_PATH= command -p readlink -f "$(LD_LIBRARY_PATH= command -p dirname "$0")")"',
        'this_dir="$(readlink -f "$(dirname "$0")")"',
      ),
      { mode: 0o755 },
    );
    assert.throws(() => verifyAppDirAppRunSanitizer(appDir), /missing a valid stale AppImage environment sanitizer/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
