#!/usr/bin/env node

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getAria2BuildScriptSha256 } from './engine-aria2-cache.js';

const ARIA2_WINDOWS_PACKAGES = [
  'autoconf',
  'automake',
  'libtool',
  'gettext-devel',
  'pkgconf',
  'make',
  'patch',
  'binutils',
  'mingw-w64-ucrt-x86_64-gcc',
  'mingw-w64-ucrt-x86_64-binutils',
  'mingw-w64-ucrt-x86_64-pkgconf',
  'mingw-w64-ucrt-x86_64-openssl',
  'mingw-w64-ucrt-x86_64-libssh2',
  'mingw-w64-ucrt-x86_64-c-ares',
  'mingw-w64-ucrt-x86_64-expat',
  'mingw-w64-ucrt-x86_64-sqlite3',
  'mingw-w64-ucrt-x86_64-zlib',
];

const FFMPEG_WINDOWS_PACKAGES = [
  'mingw-w64-ucrt-x86_64-lame',
  'mingw-w64-ucrt-x86_64-opus',
  'mingw-w64-ucrt-x86_64-libvorbis',
  'mingw-w64-ucrt-x86_64-libxml2',
];

const ARIA2_LINUX_PACKAGES = [
  'gcc',
  'g++',
  'make',
  'patch',
  'binutils',
  'autoconf',
  'automake',
  'libtool',
  'gettext',
  'autopoint',
  'pkg-config',
  'libssl-dev',
  'libssh2-1-dev',
  'libgcrypt20-dev',
  'libc-ares-dev',
  'libexpat1-dev',
  'libsqlite3-dev',
  'zlib1g-dev',
];

const FFMPEG_LINUX_PACKAGES = [
  'libmp3lame-dev',
  'libopus-dev',
  'libvorbis-dev',
  'libxml2-dev',
];

function run(command, args) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).replaceAll('\r\n', '\n').trim();
  } catch (error) {
    const detail = error.stderr?.toString().trim() || error.message;
    throw new Error(`Could not fingerprint the engine toolchain with ${command}: ${detail}`);
  }
}

function writeOutput(name, value) {
  const line = `${name}=${value}\n`;
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, line);
  } else {
    process.stdout.write(line);
  }
}

function main() {
  const target = process.env.FIRELINK_TARGET_TRIPLE;
  if (!target) throw new Error('FIRELINK_TARGET_TRIPLE is required.');

  const emitRecords = process.argv.includes('--json');
  const records = [`target=${target}`];
  if (process.platform === 'win32') {
    const msysRoot = process.env.FIRELINK_MSYS2_ROOT;
    if (!msysRoot) throw new Error('FIRELINK_MSYS2_ROOT is required on Windows.');
    const bash = path.join(msysRoot, 'usr', 'bin', 'bash.exe');
    const packages = (emitRecords
      ? ARIA2_WINDOWS_PACKAGES
      : [...ARIA2_WINDOWS_PACKAGES, ...FFMPEG_WINDOWS_PACKAGES]).join(' ');
    const msystem = run(bash, ['-lc', 'printf "%s" "${MSYSTEM:-}"']);
    if (msystem !== 'UCRT64') {
      throw new Error(`Expected the MSYS2 UCRT64 environment, got ${msystem || 'unset'}.`);
    }
    records.push(`msystem=${msystem}`);
    records.push(`msys2-packages=${run(bash, ['-lc', `pacman -Q ${packages}`])}`);
    if (emitRecords) {
      records.push(`cppunit=${run(bash, ['-lc', 'pacman -Q mingw-w64-ucrt-x86_64-cppunit'])}`);
    }
    for (const command of ['gcc', 'g++', 'ld', 'make', 'autoconf', 'automake', 'pkg-config']) {
      records.push(`${command}=${run(bash, ['-lc', `${command} --version`]).split('\n', 1)[0]}`);
    }
  } else if (process.platform === 'linux') {
    const linuxPackages = emitRecords
      ? ARIA2_LINUX_PACKAGES
      : [...ARIA2_LINUX_PACKAGES, ...FFMPEG_LINUX_PACKAGES];
    records.push(`debian-packages=${run('dpkg-query', [
      '-W',
      '-f=${binary:Package}=${Version}\\n',
      ...linuxPackages,
    ])}`);
    if (emitRecords) {
      records.push(`cppunit=${run('dpkg-query', ['-W', 'libcppunit-dev'])}`);
    }
    for (const [command, args] of [
      ['gcc', ['--version']],
      ['g++', ['--version']],
      ['ld', ['--version']],
      ['make', ['--version']],
      ['autoconf', ['--version']],
      ['automake', ['--version']],
      ['pkg-config', ['--version']],
    ]) {
      records.push(`${command}=${run(command, args).split('\n', 1)[0]}`);
    }
  } else if (process.platform === 'darwin') {
    records.push(`homebrew-packages=${run('brew', ['list', '--versions']).split('\n').filter(line =>
      /^(autoconf|automake|c-ares|cppunit|gettext|libssh2|libtool|openssl(?:@\S+)?|pkgconf|sqlite|expat) /.test(line)
    ).join('\n')}`);
    records.push(`macos-sdk=${run('xcrun', ['--show-sdk-version'])}`);
    records.push(`deployment-target=${process.env.MACOSX_DEPLOYMENT_TARGET || 'SDK default'}`);
    records.push(`xcode=${run('xcodebuild', ['-version'])}`);
    for (const command of ['clang', 'clang++', 'make', 'autoconf', 'automake', 'pkg-config']) {
      records.push(`${command}=${run(command, ['--version']).split('\n', 1)[0]}`);
    }
    records.push(`ld=${run('xcrun', ['ld', '-version_details'])}`);
  } else {
    throw new Error(`Unsupported engine toolchain host: ${process.platform}`);
  }

  const fingerprint = crypto.createHash('sha256').update(records.join('\n')).digest('hex');
  if (emitRecords) {
    process.stdout.write(`${JSON.stringify({ target, fingerprint, records })}\n`);
    return;
  }
  writeOutput('fingerprint', fingerprint);

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const sourceLockPath = path.join(repoRoot, 'engine-sources.lock.json');
  if (fs.existsSync(sourceLockPath)) {
    const sourceLock = JSON.parse(fs.readFileSync(sourceLockPath, 'utf8'));
    const aria2Source = sourceLock.targets?.[target]?.aria2c;
    if (aria2Source) {
      const canonicalize = val => {
        if (Array.isArray(val)) return val.map(canonicalize);
        if (val && typeof val === 'object') {
          return Object.fromEntries(
            Object.keys(val).sort().map(k => [k, canonicalize(val[k])])
          );
        }
        return val;
      };

      const patchPath = path.join(repoRoot, aria2Source.patch || 'scripts/aria2/firelink.patch');
      const buildShPath = path.join(repoRoot, 'scripts/aria2/build.sh');
      const patchSha = fs.existsSync(patchPath)
        ? crypto.createHash('sha256').update(fs.readFileSync(patchPath, 'utf8').replaceAll('\r\n', '\n')).digest('hex')
        : (aria2Source.patchSha256 || '');
      const buildShSha = fs.existsSync(buildShPath)
        ? getAria2BuildScriptSha256(repoRoot)
        : '';

      const aria2Records = [
        ...records,
        `aria2-source=${JSON.stringify(canonicalize(aria2Source))}`,
        `aria2-patch-sha256=${patchSha}`,
        `aria2-build-sh-sha256=${buildShSha}`,
      ];
      const aria2Fingerprint = crypto.createHash('sha256').update(aria2Records.join('\n')).digest('hex');
      writeOutput('aria2-fingerprint', aria2Fingerprint);
    }
  }
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
