#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { downloadEngineArchive } from '../engine-download.js';
import { restoreAria2Cache, saveAria2Cache, validateAria2Cache } from '../engine-aria2-cache.js';
import { sha256 } from '../engine-payload-integrity.js';
import { removePathWithRetry } from '../engine-payload-promotion.js';
import { assertProvisioningTarget, resolveTargetTriple } from '../engine-workspace.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const readJSON = relative => JSON.parse(fs.readFileSync(path.join(repo, relative), 'utf8'));
const script = name => path.join(repo, 'scripts', name);
const isWindows = process.platform === 'win32';

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: 'inherit', ...options });
}

function assertOutputAbsent(output) {
  if (fs.lstatSync(output, { throwIfNoEntry: false })) {
    throw new Error(`Comparison output already exists: ${output}`);
  }
}

async function compare() {
  const { values, positionals } = parseArgs({
    options: { output: { type: 'string' } },
    allowPositionals: true,
  });
  const [base] = positionals;
  if (positionals.length !== 1 || !['release', 'master'].includes(base) || !values.output) {
    throw new Error('Usage: node scripts/aria2/compare.js <release|master> --output <new directory>');
  }
  const target = assertProvisioningTarget(resolveTargetTriple([], {}));
  const output = path.resolve(values.output);
  assertOutputAbsent(output);

  const pins = readJSON('scripts/aria2/comparison-sources.json');
  const source = pins[base];
  const msysRoot = process.env.FIRELINK_MSYS2_ROOT || 'C:/msys64';
  const bash = isWindows ? path.join(msysRoot, 'usr', 'bin', 'bash.exe') : 'bash';
  const env = {
    ...process.env,
    FIRELINK_TARGET_TRIPLE: target,
    ...(isWindows ? { MSYSTEM: 'UCRT64', FIRELINK_MSYS2_ROOT: msysRoot } : {}),
  };
  const toolchain = JSON.parse(run(process.execPath, [script('engine-toolchain-fingerprint.js'), '--json'], {
    env, stdio: ['ignore', 'pipe', 'inherit'],
  }));

  const parent = path.dirname(output);
  fs.mkdirSync(parent, { recursive: true });
  // Autotools must build in its own workspace regardless of the output location.
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aria2-comparison-'));
  let staging;
  try {
    const patch = path.join(work, 'firelink.patch');
    fs.copyFileSync(path.join(repo, source.patch), patch);
    if (sha256(patch) !== source.patchSha256) throw new Error(`Aria2 ${base} patch checksum mismatch`);
    const testPatch = path.join(work, 'comparison-tests.patch');
    fs.copyFileSync(path.join(repo, pins.testPatch.path), testPatch);
    if (sha256(testPatch) !== pins.testPatch.sha256) throw new Error('Aria2 comparison test patch checksum mismatch');
    const buildScript = path.join(work, 'build.sh');
    fs.copyFileSync(script('aria2/build.sh'), buildScript);
    const archive = path.join(work, 'source.tar');
    await downloadEngineArchive({ name: `Aria2 ${base}`, url: source.url, archive, expectedSha256: source.sha256 });
    const extraction = path.join(work, 'source');
    fs.mkdirSync(extraction);
    run('tar', ['-xf', archive, '-C', extraction]);
    const roots = fs.readdirSync(extraction).map(name => path.join(extraction, name))
      .filter(root => fs.existsSync(path.join(root, 'configure.ac')));
    if (roots.length !== 1) throw new Error('Expected exactly one Aria2 source root');
    const [root] = roots;
    run(bash, [buildScript.replaceAll('\\', '/'), root, patch, '--check', testPatch], { env });

    const executableSuffix = isWindows ? '.exe' : '';
    const executable = `aria2c-${target}${executableSuffix}`;
    const build = path.join(root, 'firelink-build');
    const testReport = fs.readFileSync(path.join(build, 'test', 'test-suite.log'), 'utf8');
    if (!/^# PASS:\s+[1-9]\d*\s*$/m.test(testReport)) {
      throw new Error('Aria2 unit tests did not run');
    }
    const built = path.join(work, 'built');
    staging = fs.mkdtempSync(path.join(parent, '.aria2-comparison-'));
    const restored = path.join(staging, 'restored');
    const aria2CacheRoot = path.join(work, 'cache');
    fs.mkdirSync(built);
    fs.mkdirSync(restored);
    fs.copyFileSync(path.join(build, 'src', `aria2c${executableSuffix}`), path.join(built, executable));
    const cache = {
      aria2CacheRoot,
      target,
      aria2Source: source,
      buildScriptSha256: sha256(buildScript),
      toolchainFingerprint: toolchain.fingerprint,
      executableSuffix,
      isWindows,
    };
    await saveAria2Cache({ ...cache, payloadDestination: built, aria2Runtime: path.join(root, 'aria2-libs') });
    const validation = validateAria2Cache(cache);
    if (!validation.valid) throw new Error(`Aria2 build cache verification failed: ${validation.reason}`);
    restoreAria2Cache({ ...cache, payloadDestination: restored });
    for (const [relative, expected] of Object.entries(validation.manifest.files)) {
      if (sha256(path.join(restored, relative)) !== expected) {
        throw new Error(`Aria2 cache restore changed ${relative}`);
      }
    }

    const binary = path.join(restored, executable);
    if (process.platform === 'darwin') {
      run('lipo', ['-verify_arch', 'arm64', binary]);
      for (const relative of Object.keys(validation.manifest.files)) {
        run('codesign', ['--verify', '--strict', path.join(restored, relative)]);
      }
    } else if (process.platform === 'linux') {
      const elf = run('readelf', ['--program-headers', '--dynamic', binary], { stdio: ['ignore', 'pipe', 'inherit'] });
      if (/^\s*INTERP\s|\(NEEDED\)/m.test(elf)) {
        throw new Error('The Linux Aria2 comparison build requires a dynamic loader or shared library');
      }
    }

    for (const [smoke, ...args] of [
      ['smoke-aria2-resolver.js', '--require-route-contract'],
      ['smoke-aria2-transfers.js'],
      ['smoke-torrent.js', '--failure-paths'],
    ]) {
      run(process.execPath, [script(smoke), '--binary', binary, ...args], { env });
    }

    const runtime = path.join(restored, 'aria2-libs');
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
    const runtimeEnv = fs.existsSync(runtime)
      ? {
          ...env,
          OPENSSL_MODULES: runtime,
          ...(isWindows ? { [pathKey]: `${runtime}${path.delimiter}${env[pathKey] || ''}` } : {}),
        }
      : env;
    const version = run(binary, ['--version'], {
      env: runtimeEnv,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const receipt = {
      ...validation.manifest,
      base,
      upstream: { ref: source.ref, commit: source.commit, url: source.url },
      patch: source.patch,
      testPatch: pins.testPatch,
      toolchain: toolchain.records,
      configureFlags: fs.readFileSync(path.join(build, 'firelink-configure-args.txt'), 'utf8').trim().split(/\r?\n/),
      version: version.trim(),
      checks: ['aria2 unit tests', 'cache round trip', 'native binary', 'resolver', 'normal transfers', 'Torrent'],
    };
    fs.writeFileSync(path.join(restored, 'aria2-comparison.json'), `${JSON.stringify(receipt, null, 2)}\n`);
    assertOutputAbsent(output);
    fs.renameSync(restored, output);
    console.log(`Verified Aria2 ${base} comparison payload: ${output}`);
  } finally {
    try {
      if (staging) await removePathWithRetry(staging);
    } finally {
      await removePathWithRetry(work);
    }
  }
}

try {
  await compare();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
