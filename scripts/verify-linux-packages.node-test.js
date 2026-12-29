import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { LINUX_DESKTOP_CATEGORIES } from './appimage-metadata.js';
import {
  findPackageDesktopEntry,
  isSafePackagePath,
  parseDebianPackagePath,
  verifyDesktopEntryFile,
} from './verify-linux-packages.js';

const repoRoot = path.resolve(import.meta.dirname, '..');

test('parses current dpkg-deb listings without a ./ prefix', () => {
  assert.equal(
    parseDebianPackagePath('drwxr-xr-x 0/0               0 2026-07-12 07:24 usr/share/'),
    'usr/share/'
  );
});

test('parses legacy dpkg-deb listings with a ./ prefix', () => {
  assert.equal(
    parseDebianPackagePath('-rwxr-xr-x root/root     123 2026-07-12 07:24 ./usr/bin/firelink'),
    'usr/bin/firelink'
  );
});

test('accepts the package root in legacy dpkg-deb listings', () => {
  assert.equal(
    parseDebianPackagePath('drwxr-xr-x root/root       0 2026-07-12 07:24 ./'),
    ''
  );
  assert.equal(isSafePackagePath(''), true);
});

test('rejects paths outside the package usr tree', () => {
  assert.equal(isSafePackagePath('../tmp/firelink'), false);
  assert.equal(isSafePackagePath('etc/firelink'), false);
});

test('rejects malformed dpkg-deb listing lines', () => {
  assert.throws(
    () => parseDebianPackagePath('not a dpkg-deb listing'),
    /Could not parse a Debian package path/
  );
});

test('configures Linux desktop template with freedesktop categories for deb, rpm, and AppImage', () => {
  const baseConfig = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'src-tauri', 'tauri.conf.json'), 'utf8')
  );
  const linuxConfig = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'src-tauri', 'tauri.linux.conf.json'), 'utf8')
  );

  assert.equal(baseConfig.bundle.category, 'Utility');
  assert.equal(linuxConfig.bundle.linux.deb.desktopTemplate, 'linux/Firelink.desktop.hbs');
  assert.equal(linuxConfig.bundle.linux.rpm.desktopTemplate, 'linux/Firelink.desktop.hbs');

  const templatePath = path.join(repoRoot, 'src-tauri', linuxConfig.bundle.linux.deb.desktopTemplate);
  const template = fs.readFileSync(templatePath, 'utf8').replace(/\r\n/g, '\n');
  assert.match(template, /^\[Desktop Entry\]$/m);
  assert.match(template, new RegExp(`^Categories=${LINUX_DESKTOP_CATEGORIES}$`, 'm'));
  assert.match(template, /^Exec=\{\{exec\}\}\{\{exec_arg\}\}$/m);
  assert.match(template, /^StartupWMClass=\{\{exec\}\}$/m);
  assert.match(template, /^Icon=\{\{icon\}\}$/m);
  assert.match(template, /^Name=\{\{name\}\}$/m);
  assert.match(template, /^Terminal=false$/m);
  assert.match(template, /^Type=Application$/m);
  assert.match(template, /\{\{#if comment\}\}\nComment=\{\{comment\}\}\n\{\{\/if\}\}/);
  assert.match(template, /\{\{#if mime_type\}\}\nMimeType=\{\{mime_type\}\};\n\{\{\/if\}\}/);
});

test('verifyDesktopEntryFile validates categories, exec field code, MIME list, and duplicate/malformed entries', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-desktop-entry-'));
  try {
    const appsDir = path.join(root, 'usr', 'share', 'applications');
    fs.mkdirSync(appsDir, { recursive: true });
    const desktopPath = path.join(appsDir, 'Firelink.desktop');
    const validDesktop = [
      '[Desktop Entry]',
      `Categories=${LINUX_DESKTOP_CATEGORIES}`,
      'Comment=A fast cross-platform desktop download manager powered by Rust and Tauri',
      'Exec=firelink %U',
      'StartupWMClass=firelink',
      'Icon=firelink',
      'Name=Firelink',
      'Terminal=false',
      'Type=Application',
      'MimeType=application/x-bittorrent;application/x-nzb;x-scheme-handler/firelink;x-scheme-handler/magnet;',
      '',
    ].join('\n');

    fs.writeFileSync(desktopPath, validDesktop);
    assert.equal(findPackageDesktopEntry(root, 'deb'), desktopPath);
    const keys = verifyDesktopEntryFile(desktopPath, 'deb');
    assert.equal(keys.get('Categories'), LINUX_DESKTOP_CATEGORIES);

    // Injected X-AppImage-* keys remain valid alongside the trailing-semicolon MimeType list.
    fs.writeFileSync(
      desktopPath,
      `${validDesktop}X-AppImage-Version=1.6.5\n`,
    );
    verifyDesktopEntryFile(desktopPath, 'AppImage');

    // MimeType must end with a trailing semicolon per freedesktop.org desktop-file-validate rules.
    fs.writeFileSync(
      desktopPath,
      validDesktop.replace('x-scheme-handler/magnet;', 'x-scheme-handler/magnet'),
    );
    assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /trailing semicolon/);

    fs.writeFileSync(desktopPath, validDesktop.replace(`Categories=${LINUX_DESKTOP_CATEGORIES}`, 'Categories='));
    assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /Categories/);

    fs.writeFileSync(desktopPath, validDesktop.replace(`Categories=${LINUX_DESKTOP_CATEGORIES}\n`, ''));
    assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /Categories/);

    fs.writeFileSync(desktopPath, validDesktop.replace(`Categories=${LINUX_DESKTOP_CATEGORIES}`, 'Categories=Network;FileTransfer'));
    assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /Categories/);

    // Duplicate Categories key must be rejected instead of last-write-wins.
    fs.writeFileSync(
      desktopPath,
      validDesktop.replace(
        `Categories=${LINUX_DESKTOP_CATEGORIES}`,
        `Categories=\nCategories=${LINUX_DESKTOP_CATEGORIES}`,
      ),
    );
    assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /duplicate key "Categories"/);

    // Duplicate [Desktop Entry] groups and malformed lines must fail.
    fs.writeFileSync(desktopPath, `${validDesktop}\n[Desktop Entry]\nName=Shadow\n`);
    assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /duplicate \[Desktop Entry\]/);

    fs.writeFileSync(desktopPath, validDesktop.replace('Terminal=false', 'MalformedLineWithoutEquals'));
    assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /malformed line/);

    // Exec must invoke firelink with an actual %U token (not %%U, %User, or another binary).
    for (const badExec of ['Exec=firelink', 'Exec=firelink %%U', 'Exec=firelink %User', 'Exec=other %U']) {
      fs.writeFileSync(desktopPath, validDesktop.replace('Exec=firelink %U', badExec));
      assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /firelink with %U/);
    }

    // MimeType must reject missing required types and empty internal segments (;;).
    fs.writeFileSync(desktopPath, validDesktop.replace('x-scheme-handler/magnet', 'x-scheme-handler/other'));
    assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /x-scheme-handler\/magnet/);

    fs.writeFileSync(desktopPath, validDesktop.replace('application/x-nzb;', 'application/x-nzb;;'));
    assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /empty or malformed/);

    fs.writeFileSync(desktopPath, validDesktop.replace('Icon=firelink', 'Icon=other'));
    assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /Icon/);

    fs.writeFileSync(desktopPath, validDesktop.replace('StartupWMClass=firelink', 'StartupWMClass='));
    assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /StartupWMClass/);

    fs.writeFileSync(desktopPath, validDesktop.replace('Terminal=false', 'Terminal=true'));
    assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /Terminal/);

    fs.writeFileSync(desktopPath, validDesktop.replace(/^Comment=.*$/m, 'Comment=   '));
    assert.throws(() => verifyDesktopEntryFile(desktopPath, 'deb'), /Comment/);

    // Extra .desktop files must fail findPackageDesktopEntry.
    fs.writeFileSync(desktopPath, validDesktop);
    const extraDesktop = path.join(appsDir, 'Extra.desktop');
    fs.writeFileSync(extraDesktop, validDesktop);
    assert.throws(() => findPackageDesktopEntry(root, 'deb'), /expected only usr\/share\/applications\/Firelink\.desktop/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('verifyDesktopEntryFile rejects regular and dangling symlinks', { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-desktop-symlink-'));
  try {
    const target = path.join(root, 'Firelink.desktop');
    fs.writeFileSync(target, '[Desktop Entry]\nName=Firelink\n');
    const symlinkPath = path.join(root, 'symlink.desktop');
    fs.symlinkSync(target, symlinkPath);
    assert.throws(() => verifyDesktopEntryFile(symlinkPath, 'deb'), /regular file/);

    const danglingPath = path.join(root, 'dangling.desktop');
    fs.symlinkSync(path.join(root, 'missing.desktop'), danglingPath);
    assert.throws(() => verifyDesktopEntryFile(danglingPath, 'deb'), /regular file/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
