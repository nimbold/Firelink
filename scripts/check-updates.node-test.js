import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  checkRows,
  aria2Source,
  engineLockRows,
  quickjsSource,
  diffCargoMetadata,
  fetchJson,
  fetchText,
  latestBtbnFfmpegStableBuild,
  latestMartinRiedlMacArm64Release,
  hasUpdateCheckFailures,
  npmExecutable,
  npmOutdated,
  npmUpdateRows,
  printNpmReport,
  providerAssetHashes,
} from './check-updates.js';

async function withMockFetch(mockFetch, callback) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    return await callback();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function btbnAsset(tag, name, digest) {
  return {
    name,
    browser_download_url: `https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/${tag}/${name}`,
    digest,
  };
}

function btbnRelease(tag, assets, publishedAt = '2026-10-22T13:00:00Z') {
  return { tag_name: tag, published_at: publishedAt, assets };
}

test('fetchJson retries transient HTTP responses before succeeding', async () => {
  let attempts = 0;
  const result = await withMockFetch(async () => {
    attempts += 1;
    if (attempts < 3) return new Response('temporarily unavailable', { status: 503 });
    return new Response(JSON.stringify({ status: 'ok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }, () => fetchJson('https://example.test/releases'));

  assert.deepEqual(result, { status: 'ok' });
  assert.equal(attempts, 3);
});

test('fetchText does not retry terminal HTTP responses', async () => {
  let attempts = 0;
  await assert.rejects(
    () =>
      withMockFetch(async () => {
        attempts += 1;
        return new Response('not found', { status: 404 });
      }, () => fetchText('https://example.test/missing')),
    /404: https:\/\/example\.test\/missing/
  );
  assert.equal(attempts, 1);
});

test('checkRows reports an unverified row when a latest version is unavailable', () => {
  const report = checkRows(
    [{ target: 'test-target', engine: 'test-engine', version: '1.0.0', url: 'https://example.test/engine' }],
    {},
  );

  assert.equal(report.rows[0].status, 'unverified');
  assert.equal(report.counts.unverified, 1);
});

test('checkRows does not fall back to the generic release for target-specific engines', () => {
  const report = checkRows(
    [{ target: 'test-target', engine: 'ffmpeg', version: '8.1.2', url: 'https://example.test/engine' }],
    { ffmpeg: '9.0.1' },
    {},
    {},
    new Set(['ffmpeg']),
  );

  assert.equal(report.rows[0].status, 'unverified');
  assert.equal(report.counts.unverified, 1);
});

test('checkRows detects a provider hash change when version and URL are current', () => {
  const report = checkRows(
    [{
      target: 'test-target',
      engine: 'test-engine',
      version: '1.0.0',
      url: 'https://example.test/engine',
      sha256: 'a'.repeat(64),
    }],
    { 'test-engine': '1.0.0' },
    {},
    {},
    new Set(),
    {},
    { 'https://example.test/engine': 'b'.repeat(64) },
  );

  assert.equal(report.rows[0].status, 'hash-mismatch');
  assert.equal(report.counts['hash-mismatch'], 1);
});

test('checkRows fails closed when the provider supplies no digest', () => {
  const report = checkRows(
    [{
      target: 'test-target',
      engine: 'test-engine',
      version: '1.0.0',
      url: 'https://example.test/engine',
      sha256: 'a'.repeat(64),
    }],
    { 'test-engine': '1.0.0' },
  );

  assert.equal(report.rows[0].status, 'unverified');
  assert.match(report.rows[0].reason, /verifiable SHA-256/);
  assert.equal(report.counts.unverified, 1);
});

test('checkRows compares packaged source provenance without confusing the payload digest', () => {
  const report = checkRows(
    [{
      target: 'aarch64-apple-darwin',
      engine: 'ffmpeg',
      version: '9.0.1',
      url: 'https://example.test/ffmpeg.zip',
      sourceSha256: 'a'.repeat(64),
      sha256: 'b'.repeat(64),
    }],
    { ffmpeg: '9.0.1' },
    { 'aarch64-apple-darwin:ffmpeg': '9.0.1' },
    { 'aarch64-apple-darwin:ffmpeg': 'https://example.test/ffmpeg.zip' },
    new Set(['ffmpeg']),
    { 'aarch64-apple-darwin:ffmpeg': 'a'.repeat(64) },
  );

  assert.equal(report.rows[0].status, 'current');
  assert.equal(report.counts.current, 1);
});

test('checkRows detects an aria2 asset digest change when the provider supplies it', () => {
  const url = 'https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip';
  const digest = 'b'.repeat(64);
  const hashes = providerAssetHashes({
    aria2: { assets: [{ browser_download_url: url, digest: `sha256:${digest}` }] },
  });

  const report = checkRows(
    [{
      target: 'x86_64-pc-windows-msvc',
      engine: 'aria2c',
      version: '1.37.0',
      url,
      sha256: 'a'.repeat(64),
    }],
    { aria2c: '1.37.0' },
    {},
    {},
    new Set(),
    {},
    hashes.hashesByUrl,
  );

  assert.equal(report.rows[0].status, 'hash-mismatch');
  assert.equal(report.counts['hash-mismatch'], 1);
});

test('GitHub engine digests require the exact target asset name and release URL', () => {
  const tag = '2026.10.20';
  const windowsDigest = 'a'.repeat(64);
  const hashes = providerAssetHashes({
    ytDlp: {
      tag_name: tag,
      assets: [
        {
          name: 'yt-dlp_win.zip',
          browser_download_url: `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}/yt-dlp_win.zip`,
          digest: `sha256:${windowsDigest}`,
        },
        {
          name: 'yt-dlp_macos.zip',
          browser_download_url: `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}/yt-dlp_linux.zip`,
          digest: `sha256:${'b'.repeat(64)}`,
        },
      ],
    },
    quickjs: {
      tag_name: `v${tag}`,
      assets: [{
        name: 'qjs-linux-x86_64',
        browser_download_url: `https://github.com/quickjs-ng/quickjs/releases/download/v${tag}/qjs-windows-x86_64.exe`,
        digest: `sha256:${'c'.repeat(64)}`,
      }],
    },
  });

  assert.deepEqual(hashes.hashesByTargetEngine, {
    'x86_64-pc-windows-msvc:yt-dlp': windowsDigest,
  });
  assert.equal(hashes.urlsByTargetEngine['x86_64-unknown-linux-gnu:yt-dlp'], undefined);

  const report = checkRows(
    [{
      target: 'x86_64-unknown-linux-gnu',
      engine: 'yt-dlp',
      version: tag,
      url: `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}/yt-dlp_linux.zip`,
      sha256: 'b'.repeat(64),
    }],
    { 'yt-dlp': tag },
    {},
    hashes.urlsByTargetEngine,
    new Set(),
    hashes.hashesByTargetEngine,
    hashes.hashesByUrl,
  );
  assert.equal(report.rows[0].status, 'unverified');
  assert.match(report.rows[0].reason, /verifiable SHA-256/);
});

test('GitHub engine assets without a digest remain unverified', () => {
  const tag = 'v0.18.0';
  const hashes = providerAssetHashes({
    quickjs: {
      tag_name: tag,
      assets: [{
        name: 'qjs-linux-x86_64',
        browser_download_url: `https://github.com/quickjs-ng/quickjs/releases/download/${tag}/qjs-linux-x86_64`,
      }],
    },
  });
  const report = checkRows(
    [{
      target: 'x86_64-unknown-linux-gnu',
      engine: 'quickjs',
      version: '0.18.0',
      url: `https://github.com/quickjs-ng/quickjs/releases/download/${tag}/qjs-linux-x86_64`,
      sha256: 'd'.repeat(64),
    }],
    { quickjs: '0.18.0' },
    {},
    hashes.urlsByTargetEngine,
    new Set(),
    hashes.hashesByTargetEngine,
    hashes.hashesByUrl,
  );

  assert.equal(report.rows[0].status, 'unverified');
  assert.match(report.rows[0].reason, /verifiable SHA-256/);
});

test('macOS yt-dlp uses the locked official archive identity and fails closed on bad metadata', () => {
  const target = 'aarch64-apple-darwin';
  const tag = '2026.10.21';
  const url = `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}/yt-dlp_macos.zip`;
  const archiveDigest = 'a'.repeat(64);
  const row = {
    target,
    engine: 'yt-dlp',
    version: tag,
    url,
    sourceSha256: archiveDigest,
    sha256: 'b'.repeat(64),
  };
  const reportFor = hashes => checkRows(
    [row],
    { 'yt-dlp': tag },
    {},
    hashes.urlsByTargetEngine,
    new Set(),
    hashes.hashesByTargetEngine,
    hashes.hashesByUrl,
  );
  const validAsset = {
    name: 'yt-dlp_macos.zip',
    browser_download_url: url,
    digest: `sha256:${archiveDigest}`,
  };

  const validHashes = providerAssetHashes({
    ytDlp: { tag_name: tag, assets: [validAsset] },
  });
  assert.equal(validHashes.hashesByTargetEngine[`${target}:yt-dlp`], archiveDigest);
  assert.equal(reportFor(validHashes).rows[0].status, 'current');

  const wrongAssetHashes = providerAssetHashes({
    ytDlp: {
      tag_name: tag,
      assets: [{
        ...validAsset,
        browser_download_url: `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}/yt-dlp_linux.zip`,
      }],
    },
  });
  assert.equal(wrongAssetHashes.hashesByTargetEngine[`${target}:yt-dlp`], undefined);
  assert.equal(reportFor(wrongAssetHashes).rows[0].status, 'unverified');

  const missingDigestHashes = providerAssetHashes({
    ytDlp: { tag_name: tag, assets: [{ name: validAsset.name, browser_download_url: url }] },
  });
  assert.equal(missingDigestHashes.urlsByTargetEngine[`${target}:yt-dlp`], url);
  assert.equal(missingDigestHashes.hashesByTargetEngine[`${target}:yt-dlp`], undefined);
  assert.equal(reportFor(missingDigestHashes).rows[0].status, 'unverified');
});

test('checkRows preserves independent row results when one provider is unavailable', () => {
  const report = checkRows(
    [
      { target: 'test-target', engine: 'yt-dlp', version: '1.0.0', url: 'https://example.test/yt-dlp' },
      { target: 'test-target', engine: 'quickjs', version: '1.0.0', url: 'https://example.test/quickjs' },
    ],
    { 'yt-dlp': '1.0.0', quickjs: '1.0.0' },
    {},
    {},
    new Set(),
    {},
    {},
    {},
    { quickjs: { status: 'unverified', detail: 'GitHub response failed' } },
  );

  assert.deepEqual(
    report.rows.map(row => [row.engine, row.status]),
    [['yt-dlp', 'current'], ['quickjs', 'unverified']],
  );
  assert.equal(report.counts.current, 1);
  assert.equal(report.counts.unverified, 1);
});

test('checkRows reports provider-behind instead of using generic FFmpeg data', () => {
  const report = checkRows(
    [{ target: 'test-target', engine: 'ffmpeg', version: '9.0.1', url: 'https://example.test/ffmpeg' }],
    { ffmpeg: '9.0.2' },
    {},
    {},
    new Set(['ffmpeg']),
    {},
    {},
    { 'test-target:ffmpeg': { status: 'provider-behind', detail: 'matching target build is not published' } },
  );

  assert.equal(report.rows[0].status, 'provider-behind');
  assert.equal(report.rows[0].latest, undefined);
  assert.equal(report.counts['provider-behind'], 1);
});

test('checkRows treats official ffmpeg.org source tarballs as current when version and URL match', () => {
  const url = 'https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz';
  const report = checkRows(
    [{ target: 'x86_64-unknown-linux-gnu', engine: 'ffmpeg', version: '9.1', url, sha256: 'a'.repeat(64) }],
    { ffmpeg: '9.1' },
    { 'x86_64-unknown-linux-gnu:ffmpeg': '9.1' },
    { 'x86_64-unknown-linux-gnu:ffmpeg': url },
    new Set(['ffmpeg']),
    {},
    {},
    {},
  );

  assert.equal(report.rows[0].status, 'current');
  assert.equal(report.counts.current, 1);
});

test('checkRows still reports QuickJS after an FFmpeg provider failure', () => {
  const report = checkRows(
    [
      { target: 'test-target', engine: 'ffmpeg', version: '9.0.1', url: 'https://example.test/ffmpeg' },
      { target: 'test-target', engine: 'quickjs', version: '0.17.0', url: 'https://example.test/quickjs' },
    ],
    { ffmpeg: '9.0.2', quickjs: '0.18.0' },
    { 'test-target:quickjs': '0.18.0' },
    {},
    new Set(['ffmpeg']),
    {},
    {},
    { 'test-target:ffmpeg': { status: 'unverified', detail: 'FFmpeg provider request failed' } },
  );

  assert.deepEqual(
    report.rows.map(row => [row.engine, row.status]),
    [['ffmpeg', 'unverified'], ['quickjs', 'outdated']],
  );
  assert.equal(report.rows.length, 2);
  assert.equal(report.counts.unverified, 1);
  assert.equal(report.counts.outdated, 1);
});

test('update checks fail when npm or Cargo rows are outdated', () => {
  assert.equal(hasUpdateCheckFailures({
    outdatedCount: 1,
    engineIssueCount: 0,
    providerFailures: [],
    providerBehind: [],
  }), true);
});

test('update checks pass only when every blocking count is clear', () => {
  assert.equal(hasUpdateCheckFailures({
    outdatedCount: 0,
    engineIssueCount: 0,
    providerFailures: [],
    providerBehind: [],
  }), false);
});

test('npm outdated runs the Windows command shim through a shell', () => {
  assert.equal(npmExecutable('win32'), 'npm.cmd');
  assert.equal(npmExecutable('darwin'), 'npm');
  assert.equal(npmExecutable('linux'), 'npm');

  let shellCommand;
  let shellOptions;
  let fileRunCalled = false;
  assert.deepEqual(npmOutdated(process.cwd(), {
    platform: 'win32',
    runFile: () => { fileRunCalled = true; },
    runShell: (command, options) => {
      shellCommand = command;
      shellOptions = options;
      return '{}';
    },
  }), {});
  assert.equal(shellCommand, 'npm.cmd outdated --all --json');
  assert.equal(shellOptions.cwd, process.cwd());
  assert.equal(shellOptions.encoding, 'utf8');
  assert.equal(fileRunCalled, false);
});

test('npm outages and malformed responses cannot produce a current report', () => {
  const run = stdout => npmOutdated(process.cwd(), {
    platform: 'linux',
    runFile: () => { throw Object.assign(new Error('failed'), { status: 1, stdout }); },
  });
  for (const output of ['', '{}', '[]', '{"error":{"code":"EAI_AGAIN"}}']) {
    assert.throws(() => run(output), /npm outdated/);
  }
  const updates = { dep: { current: '1.0.0', wanted: '1.1.0', latest: '2.0.0' } };
  assert.deepEqual(run(JSON.stringify(updates)), updates);
  for (const field of ['current', 'wanted', 'latest']) {
    assert.throws(() => npmUpdateRows({ dep: { ...updates.dep, [field]: 'invalid' } }), /invalid/);
  }
  assert.throws(() => npmUpdateRows({ dep: [] }), /empty/);
});

test('npm update rows deduplicate nested records and retain compatible and major versions', () => {
  const rows = npmUpdateRows({
    '@babel/runtime': [
      {
        current: '7.29.7',
        wanted: '7.29.10',
        latest: '8.0.7',
        dependent: 'react-i18next',
        location: '/workspace/node_modules/@babel/runtime',
      },
      {
        current: '7.29.7',
        wanted: '7.29.10',
        latest: '8.0.7',
        dependent: 'another-package',
        location: '/workspace/node_modules/@babel/runtime',
      },
      {
        current: '7.29.7',
        wanted: '7.29.10',
        latest: '8.0.7',
        dependent: 'react-i18next',
        location: '/workspace/node_modules/@babel/runtime',
      },
    ],
  });

  assert.deepEqual(rows, [{
    name: '@babel/runtime',
    current: '7.29.7',
    wanted: '7.29.10',
    latest: '8.0.7',
    lockfileOnly: false,
    dependents: ['another-package', 'react-i18next'],
  }]);
});

test('a peer cannot turn a direct major upgrade into a compatible update', () => {
  const location = 'node_modules/@types/node';
  const options = { lockfilePackages: {
    '': { devDependencies: { '@types/node': '^22.20.8' } },
    [location]: { version: '22.20.8' },
  } };
  const direct = { location, current: '22.20.8', wanted: '22.20.8', latest: '26.6.12' };
  const peer = { ...direct, wanted: '26.6.12', dependent: 'vite' };
  for (const records of [[direct], [peer, direct], [peer]]) {
    const rows = npmUpdateRows({ '@types/node': records }, options);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].requiresRangeChange, true);
    assert.equal(rows[0].latest, '26.6.12');
  }
  const compatible = npmUpdateRows({ '@types/node': [
    peer, { ...direct, wanted: '22.20.9' },
  ] }, options);
  assert.equal(compatible.length, 1);
  assert.equal(compatible[0].wanted, '22.20.9');
  assert.ok(!compatible[0].requiresRangeChange);
});

test('a direct dependency range does not govern a separate nested copy', () => {
  const location = 'node_modules/parent/node_modules/dep';
  const rows = npmUpdateRows({
    dep: { location, current: '2.0.0', wanted: '2.0.1', latest: '2.0.1' },
  }, { lockfilePackages: {
    '': { dependencies: { dep: '^1.0.0' } },
    'node_modules/dep': { version: '1.0.0' },
    [location]: { version: '2.0.0' },
  } });
  assert.equal(rows.length, 1);
  assert.ok(!rows[0].requiresRangeChange);
});

test('locationless npm results preserve direct ranges only for identifiable copies', () => {
  const options = { lockfilePackages: {
    '': { dependencies: { dep: '^1.0.0' } },
    'node_modules/dep': { version: '1.0.0' },
    'node_modules/parent/node_modules/dep': { version: '2.0.0' },
  } };
  const direct = { current: '1.0.0', wanted: '1.0.0', latest: '2.0.1' };
  const peer = { ...direct, wanted: '2.0.1' };
  const nested = { ...peer, current: '2.0.0' };
  const rows = npmUpdateRows({ dep: [direct, peer, nested] }, options);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].requiresRangeChange, true);
  assert.ok(!rows[1].requiresRangeChange);
  options.lockfilePackages['node_modules/parent/node_modules/dep'].version = '1.0.0';
  assert.throws(() => npmUpdateRows({ dep: peer }, options), /ambiguous/);
});

test('npm update rows safely ignore absent optional platform packages', () => {
  const rows = npmUpdateRows({
    '@rolldown/binding-linux-x64-gnu': {
      wanted: '1.2.14',
      latest: '1.2.14',
      dependent: 'rolldown',
      location: '/workspace/node_modules/@rolldown/binding-linux-x64-gnu',
    },
    '@types/node': [
      {
        wanted: '26.6.5',
        latest: '26.6.5',
        dependent: 'vite',
      },
      {
        wanted: '26.6.5',
        latest: '26.6.5',
        dependent: 'vitest',
      },
    ],
  }, {
    cwd: '/workspace',
    lockfilePackages: {
      'node_modules/@rolldown/binding-linux-x64-gnu': { version: '1.2.14' },
      'node_modules/@types/node': { version: '26.6.5' },
    },
  });

  assert.deepEqual(rows, []);
});

test('npm update rows find compatible lockfile updates for absent optional packages', () => {
  const rows = npmUpdateRows({
    '@rolldown/binding-linux-x64-gnu': {
      wanted: '1.2.14',
      latest: '1.2.14',
      dependent: 'rolldown',
    },
  }, {
    cwd: '/workspace',
    lockfilePackages: {
      'node_modules/@rolldown/binding-linux-x64-gnu': { version: '1.2.12' },
    },
  });

  assert.deepEqual(rows, [{
    name: '@rolldown/binding-linux-x64-gnu',
    current: '1.2.12',
    wanted: '1.2.14',
    latest: '1.2.14',
    lockfileOnly: true,
    dependents: ['rolldown'],
  }]);
});

test('npm update rows distinguish bundled copies from independently updatable copies', () => {
  const rows = npmUpdateRows({
    helper: [
      { current: '1.0.0', wanted: '1.1.0', latest: '1.1.0', location: '/workspace/node_modules/container/node_modules/helper' },
      { current: '1.0.0', wanted: '1.1.0', latest: '1.1.0', location: '/workspace/node_modules/helper' },
    ],
  }, {
    cwd: '/workspace',
    lockfilePackages: {
      'node_modules/container/node_modules/helper': { version: '1.0.0', inBundle: true },
      'node_modules/helper': { version: '1.0.0' },
    },
  });

  assert.equal(rows.length, 2);
  assert.equal(rows.filter(row => row.bundled).length, 1);
  assert.equal(rows.filter(row => !row.bundled).length, 1);
});

test('npm update rows recognize absent bundled packages without a location', () => {
  const rows = npmUpdateRows({ helper: { wanted: '1.1.0', latest: '1.1.0' } }, {
    lockfilePackages: {
      'node_modules/container/node_modules/helper': { version: '1.0.0', inBundle: true },
    },
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].bundled, true);
  assert.equal(rows[0].lockfileOnly, true);
});

test('locationless bundled copies are matched by installed version', () => {
  const rows = npmUpdateRows({ helper: [
    { current: '1.0.0', wanted: '1.1.0', latest: '2.1.0' },
    { current: '2.0.0', wanted: '2.1.0', latest: '2.1.0' },
  ] }, { lockfilePackages: {
    'node_modules/a/node_modules/helper': { version: '1.0.0', inBundle: true },
    'node_modules/b/node_modules/helper': { version: '2.0.0', inBundle: true },
  } });
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.bundled));
});

test('locationless mixed copies remain actionable when their ownership is ambiguous', () => {
  const rows = npmUpdateRows({ helper: [
    { wanted: '1.1.0', latest: '2.1.0' },
    { wanted: '2.1.0', latest: '2.1.0' },
  ] }, { lockfilePackages: {
    'node_modules/a/node_modules/helper': { version: '1.0.0', inBundle: true },
    'node_modules/b/node_modules/helper': { version: '2.0.0' },
  } });
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => !row.bundled));
});

test('bundled updates prevent an all-current report', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-npm-report-'));
  try {
    fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({ packages: {
      'node_modules/container/node_modules/helper': { version: '1.0.0', inBundle: true },
    } }));
    const outdatedCount = printNpmReport('test', {
      helper: { wanted: '1.1.0', latest: '1.1.0' },
    }, cwd);
    assert.equal(outdatedCount, 1);
    assert.equal(hasUpdateCheckFailures({
      outdatedCount, engineIssueCount: 0, providerFailures: [], providerBehind: [],
    }), true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('npm update rows match duplicate optional records to lockfile wanted versions', () => {
  const rows = npmUpdateRows({
    'lightningcss-linux-x64-gnu': [
      { wanted: '1.32.0', latest: '1.33.0', dependent: 'lightningcss' },
      { wanted: '1.33.0', latest: '1.33.0', dependent: 'lightningcss' },
    ],
  }, {
    cwd: '/workspace',
    lockfilePackages: {
      'node_modules/lightningcss-linux-x64-gnu': { version: '1.32.0' },
      'node_modules/vite/node_modules/lightningcss-linux-x64-gnu': { version: '1.33.0' },
    },
  });

  assert.deepEqual(rows, []);
});

test('npm update rows retain stale duplicates when current is absent on this platform', () => {
  const rows = npmUpdateRows({
    'lightningcss-linux-x64-gnu': [
      { wanted: '1.33.0', latest: '1.33.0', dependent: 'lightningcss' },
      { wanted: '1.33.0', latest: '1.33.0', dependent: 'lightningcss' },
    ],
  }, {
    cwd: '/workspace',
    lockfilePackages: {
      'node_modules/lightningcss-linux-x64-gnu': { version: '1.32.0' },
      'node_modules/vite/node_modules/lightningcss-linux-x64-gnu': { version: '1.33.0' },
    },
  });

  assert.deepEqual(rows, [{
    name: 'lightningcss-linux-x64-gnu',
    current: '1.32.0',
    wanted: '1.33.0',
    latest: '1.33.0',
    lockfileOnly: true,
    dependents: ['lightningcss'],
  }]);
});

test('npm update rows recognize a prerelease to its compatible stable version', () => {
  const rows = npmUpdateRows({
    package: {
      current: '1.0.0-rc.1',
      wanted: '1.0.0',
      latest: '2.0.0',
    },
  });

  assert.deepEqual(rows, [{
    name: 'package',
    current: '1.0.0-rc.1',
    wanted: '1.0.0',
    latest: '2.0.0',
    lockfileOnly: false,
    dependents: [],
  }]);
});

test('npm update rows ignore absent optional packages that are not in the lockfile', () => {
  assert.deepEqual(npmUpdateRows({
    'optional-package': {
      wanted: '1.2.0',
      latest: '2.0.0',
    },
  }, { cwd: '/workspace' }), []);
});

test('npm update rows fail closed when an absent duplicate has ambiguous lockfile versions', () => {
  assert.throws(() => npmUpdateRows({
    package: {
      wanted: '1.2.0',
      latest: '2.0.0',
    },
  }, {
    lockfilePackages: {
      'node_modules/first/node_modules/package': { version: '1.0.0' },
      'node_modules/second/node_modules/package': { version: '1.1.0' },
    },
  }), /omitted locations for duplicate package-lock entries/);
});

test('npm update rows fail closed for malformed package records', () => {
  assert.throws(
    () => npmUpdateRows({ broken: [{ current: '1.0.0', latest: '2.0.0' }] }),
    /omitted wanted or latest version/,
  );
});

test('selects a complete BtbN build for the current stable series', async () => {
  const digest = value => `sha256:${value.repeat(64)}`;
  const tag = 'autobuild-test';
  const release = btbnRelease(tag, [
      btbnAsset(tag, 'ffmpeg-n9.0.1-11-ge47273f4d9-win64-gpl-9.0.zip', digest('a')),
      btbnAsset(tag, 'ffmpeg-n9.0.1-11-ge47273f4d9-linux64-gpl-9.0.tar.xz', digest('b')),
      btbnAsset(tag, 'ffmpeg-n8.1.2-50-g1a748fe2cd-win64-gpl-8.1.zip', digest('c')),
    ]);
  const result = await withMockFetch(
    async url => {
      assert.equal(String(url), 'https://api.github.com/repos/FFmpeg-Builds/FFmpeg-Builds/releases?per_page=10');
      return new Response(JSON.stringify([release]), { status: 200 });
    },
    () => latestBtbnFfmpegStableBuild('9.0.1'),
  );

  assert.equal(result.version, '9.0.1-11-ge47273f4d9');
  assert.equal(
    result.urls.windows,
    `https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/${tag}/ffmpeg-n9.0.1-11-ge47273f4d9-win64-gpl-9.0.zip`,
  );
  assert.equal(result.hashes.linux, 'b'.repeat(64));
});

test('rejects BtbN-owner asset URLs after the FFmpeg-Builds repository transfer', async () => {
  const tag = 'autobuild-test';
  const windowsName = 'ffmpeg-n9.0.1-11-ge47273f4d9-win64-gpl-9.0.zip';
  const linuxName = 'ffmpeg-n9.0.1-11-ge47273f4d9-linux64-gpl-9.0.tar.xz';
  const wrongOwnerWindows = {
    ...btbnAsset(tag, windowsName, `sha256:${'a'.repeat(64)}`),
    browser_download_url: `https://github.com/BtbN/FFmpeg-Builds/releases/download/${tag}/${windowsName}`,
  };
  const release = btbnRelease(tag, [
    wrongOwnerWindows,
    btbnAsset(tag, linuxName, `sha256:${'b'.repeat(64)}`),
  ]);
  const result = await withMockFetch(
    async () => new Response(JSON.stringify([release]), { status: 200 }),
    () => latestBtbnFfmpegStableBuild('9.0.1'),
  );

  assert.equal(result, undefined);
});

test('selects a complete BtbN build for a two-part stable version and tag-exact assets', async () => {
  const digest = value => `sha256:${value.repeat(64)}`;
  const tag = 'autobuild-test';
  const release = btbnRelease(tag, [
      btbnAsset(tag, 'ffmpeg-n9.0-win64-gpl-9.0.zip', digest('e')),
      btbnAsset(tag, 'ffmpeg-n9.0-linux64-gpl-9.0.tar.xz', digest('f')),
    ]);
  const result = await withMockFetch(
    async () => new Response(JSON.stringify([release]), { status: 200 }),
    () => latestBtbnFfmpegStableBuild('9.0'),
  );

  assert.equal(result.version, '9.0');
  assert.equal(
    result.urls.windows,
    `https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/${tag}/ffmpeg-n9.0-win64-gpl-9.0.zip`,
  );
  assert.equal(result.hashes.linux, 'f'.repeat(64));
});

test('rejects an incomplete BtbN stable target tuple', async () => {
  const release = btbnRelease('autobuild-test', [btbnAsset(
      'autobuild-test',
      'ffmpeg-n9.0.1-11-ge47273f4d9-win64-gpl-9.0.zip',
      `sha256:${'a'.repeat(64)}`,
    )]);
  const result = await withMockFetch(
    async () => new Response(JSON.stringify([release]), { status: 200 }),
    () => latestBtbnFfmpegStableBuild('9.0.1'),
  );
  assert.equal(result, undefined);
});

test('rejects BtbN assets with a mismatched target URL or an absent digest', async () => {
  const tag = 'autobuild-test';
  const windowsName = 'ffmpeg-n9.0.1-11-ge47273f4d9-win64-gpl-9.0.zip';
  const linuxName = 'ffmpeg-n9.0.1-11-ge47273f4d9-linux64-gpl-9.0.tar.xz';
  const linux = btbnAsset(tag, linuxName, `sha256:${'b'.repeat(64)}`);
  const badWindowsUrl = {
    ...btbnAsset(tag, windowsName, `sha256:${'a'.repeat(64)}`),
    browser_download_url: `https://github.com/BtbN/FFmpeg-Builds/releases/download/${tag}/${linuxName}`,
  };
  const missingDigest = btbnAsset(tag, windowsName, undefined);

  const mismatched = await withMockFetch(
    async () => new Response(JSON.stringify([btbnRelease(tag, [badWindowsUrl, linux])]), { status: 200 }),
    () => latestBtbnFfmpegStableBuild('9.0.1'),
  );
  assert.equal(mismatched, undefined);

  const absentDigest = await withMockFetch(
    async () => new Response(JSON.stringify([btbnRelease(tag, [missingDigest, linux])]), { status: 200 }),
    () => latestBtbnFfmpegStableBuild('9.0.1'),
  );
  assert.equal(absentDigest, undefined);
});

test('does not fall back to an older BtbN build when the newest matching release is incomplete', async () => {
  const newestTag = 'autobuild-newest';
  const olderTag = 'autobuild-older';
  const windowsName = 'ffmpeg-n9.0.1-12-g123456789ab-win64-gpl-9.0.zip';
  const linuxName = 'ffmpeg-n9.0.1-12-g123456789ab-linux64-gpl-9.0.tar.xz';
  const olderWindowsName = 'ffmpeg-n9.0.1-11-ge47273f4d9-win64-gpl-9.0.zip';
  const olderLinuxName = 'ffmpeg-n9.0.1-11-ge47273f4d9-linux64-gpl-9.0.tar.xz';
  const releases = [
    btbnRelease(olderTag, [
        btbnAsset(olderTag, olderWindowsName, `sha256:${'c'.repeat(64)}`),
        btbnAsset(olderTag, olderLinuxName, `sha256:${'d'.repeat(64)}`),
      ], '2026-10-21T13:07:52Z'),
    btbnRelease(newestTag, [
        btbnAsset(newestTag, windowsName, undefined),
        btbnAsset(newestTag, linuxName, `sha256:${'b'.repeat(64)}`),
      ], '2026-10-22T13:07:34Z'),
  ];
  const result = await withMockFetch(
    async () => new Response(JSON.stringify(releases), { status: 200 }),
    () => latestBtbnFfmpegStableBuild('9.0.1'),
  );

  assert.equal(result, undefined);
});

test('requires a complete Martin Riedl stable artifact and digest', async () => {
  const html = `
    <h2>Download Release Build</h2>
    <div><h3>macOS (Apple Silicon/arm64)</h3>
    <p><b>Release: </b>9.0.1</p>
    <a href="/download/macos/arm64/build/ffmpeg.zip">FFmpeg (ZIP)</a></div>`;
  const result = await withMockFetch(
    async url => new Response(
      String(url).endsWith('.sha256') ? `${'d'.repeat(64)}  ffmpeg.zip\n` : html,
      { status: 200 },
    ),
    () => latestMartinRiedlMacArm64Release(),
  );
  assert.deepEqual(result, {
    version: '9.0.1',
    url: 'https://ffmpeg.martin-riedl.de/download/macos/arm64/build/ffmpeg.zip',
    sha256: 'd'.repeat(64),
  });
});

test('reports compatible Cargo resolution drift from structured metadata', () => {
  const metadata = versions => ({
    packages: Object.entries(versions).map(([name, version]) => ({
      name,
      version,
      source: 'registry+https://github.com/rust-lang/crates.io-index',
    })),
  });
  assert.deepEqual(
    diffCargoMetadata(metadata({ indexmap: '2.14.1', serde: '1.0.229' }), metadata({
      indexmap: '2.14.2',
      serde: '1.0.229',
    })),
    [{
      name: 'indexmap',
      version: '2.14.1',
      latest: '2.14.2',
      source: 'registry+https://github.com/rust-lang/crates.io-index',
    }],
  );
});

test('reports packages added to or removed from the resolved Cargo graph', () => {
  const metadata = packages => ({
    packages: packages.map(([name, version]) => ({
      name,
      version,
      source: 'registry+https://github.com/rust-lang/crates.io-index',
    })),
  });

  assert.deepEqual(
    diffCargoMetadata(
      metadata([['removed-crate', '1.0.0'], ['stable-crate', '1.0.0']]),
      metadata([['added-crate', '2.0.0'], ['stable-crate', '1.0.0']]),
    ),
    [
      {
        name: 'added-crate',
        version: null,
        latest: '2.0.0',
        source: 'registry+https://github.com/rust-lang/crates.io-index',
      },
      {
        name: 'removed-crate',
        version: '1.0.0',
        latest: null,
        source: 'registry+https://github.com/rust-lang/crates.io-index',
      },
    ],
  );
});

test('macOS QuickJS never compares a source archive with the prebuilt binary', () => {
  const { urlsByTargetEngine } = providerAssetHashes({
    quickjs: {
      tag_name: 'v0.18.0',
      assets: [{
        name: 'qjs-darwin-arm64',
        browser_download_url: 'https://github.com/quickjs-ng/quickjs/releases/download/v0.18.0/qjs-darwin-arm64',
      }],
    },
  });
  assert.equal(urlsByTargetEngine['aarch64-apple-darwin:quickjs'], undefined);
});

test('QuickJS resolves the exact release tag and hashes its commit archive', async () => {
  const sha = 'a'.repeat(40);
  const tag = 'v0.18.0';
  const requests = [];
  const source = await withMockFetch(async url => {
    requests.push(url);
    return requests.length === 1
      ? Response.json({ ref: `refs/tags/${tag}`, object: { type: 'commit', sha } })
      : new Response('abc');
  }, () => quickjsSource({ tag_name: tag }));
  const archive = `https://codeload.github.com/quickjs-ng/quickjs/tar.gz/${sha}`;
  assert.deepEqual(requests, [
    `https://api.github.com/repos/quickjs-ng/quickjs/git/ref/tags/${tag}`,
    archive,
  ]);
  assert.equal(source.url, archive);
  assert.equal(source.sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('QuickJS rejects stale or malformed tag responses before downloading', async () => {
  for (const ref of [
    { ref: 'refs/tags/v0.17.0', object: { type: 'commit', sha: 'a'.repeat(40) } },
    { ref: 'refs/tags/v0.18.0', object: { type: 'commit', sha: '../main' } },
  ]) {
    await withMockFetch(async () => Response.json(ref), () =>
      assert.rejects(quickjsSource({ tag_name: 'v0.18.0' }), /source commit/));
  }
});

test('aria2 hashes only a unique canonical archive when the provider lacks a digest', async () => {
  const url = 'https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0.tar.xz';
  const asset = { name: 'aria2-1.37.0.tar.xz', browser_download_url: url, digest: null, size: 3 };
  const source = (...assets) => aria2Source({ tag_name: 'release-1.37.0', assets });
  const requests = [];
  await withMockFetch(async request => {
    requests.push(request);
    return new Response('abc');
  }, async () => {
    await assert.rejects(source(asset, asset), /ambiguous/);
    await assert.rejects(source({ ...asset, browser_download_url: url + '?other' }), /ambiguous/);
    await assert.rejects(source({ ...asset, digest: 'bad' }), /Invalid/);
    const digest = 'b'.repeat(64);
    assert.equal((await source({ ...asset, digest: `sha256:${digest}` })).sha256, digest);
    assert.deepEqual(requests, []);
    assert.deepEqual(await source(asset), {
      url, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    });
    assert.deepEqual(requests, [url]);
  });
  await withMockFetch(async () => new Response('abc', { status: 206 }), () =>
    assert.rejects(source(asset), /complete source archive/));
});

test('QuickJS rejects a non-string commit even if it coerces to a valid SHA', async () => {
  const ref = { ref: 'refs/tags/v0.18.0', object: { type: 'commit', sha: ['a'.repeat(40)] } };
  await withMockFetch(async () => Response.json(ref), () =>
    assert.rejects(quickjsSource({ tag_name: 'v0.18.0' }), /source commit/));
});

test('aria2 rejects non-string digests and truncated 200 responses', async () => {
  const asset = {
    name: 'aria2-1.37.0.tar.xz',
    browser_download_url: 'https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0.tar.xz',
    size: 4,
  };
  const source = digest => aria2Source({ tag_name: 'release-1.37.0', assets: [{ ...asset, digest }] });
  await withMockFetch(async () => new Response('abc'), async () => {
    await assert.rejects(source([`sha256:${'a'.repeat(64)}`]), /Invalid/);
    await assert.rejects(source(null), /size/);
  });
});

test('a packaged executable digest cannot substitute for missing source provenance', () => {
  const target = 'aarch64-apple-darwin';
  const key = `${target}:quickjs`;
  const url = 'https://codeload.github.com/quickjs-ng/quickjs/tar.gz/' + 'a'.repeat(40);
  const sha256 = 'b'.repeat(64);
  const report = checkRows(
    [{ target, engine: 'quickjs', version: '0.18.0', url, sourceSha256: undefined, sha256 }],
    { quickjs: '0.18.0' }, {}, { [key]: url }, new Set(), { [key]: sha256 },
  );
  assert.notEqual(report.rows[0].status, 'current');
});

test('archive retries start from the original URL with a fresh digest and timeout', async () => {
  const url = 'https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0.tar.xz';
  const release = {
    tag_name: 'release-1.37.0',
    assets: [{ name: 'aria2-1.37.0.tar.xz', browser_download_url: url, size: 3 }],
  };
  const cdn = 'https://release-assets.githubusercontent.com/file';
  const requests = [];
  const result = await withMockFetch(async (request, options) => {
    requests.push([request, options.signal]);
    if (request === url) return Response.redirect(cdn, 302);
    return new Response(requests.length === 2 ? 'ab' : 'abc');
  }, () => aria2Source(release));
  assert.deepEqual(requests.map(([request]) => request), [url, cdn, url, cdn]);
  assert.equal(requests[0][1], requests[1][1]);
  assert.notEqual(requests[0][1], requests[2][1]);
  assert.equal(result.sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

  const destinations = new Set();
  await withMockFetch(async request => {
    destinations.add(request);
    return Response.redirect('https://release-assets.githubusercontent.com.example.org/file?token=secret', 302);
  }, () => assert.rejects(aria2Source(release), error =>
    /Unexpected source archive redirect/.test(error.message) && !error.message.includes('secret')));
  assert.deepEqual([...destinations], [url]);
});

test('missing targets and engine entries cannot silently reduce update coverage', () => {
  for (const [file, packaged, count] of [
    ['engines.lock.json', true, 4],
    ['engine-sources.lock.json', false, 8],
  ]) {
    const lock = JSON.parse(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'));
    const rows = engineLockRows(lock, packaged);
    assert.equal(rows.length, count);
    assert.ok(rows.every(row => Object.hasOwn(row, 'sourceSha256') === packaged));
    const entry = lock.targets[rows[0].target];
    delete (packaged ? entry.engines : entry).quickjs;
    assert.throws(() => engineLockRows(lock, packaged), /quickjs/);
    delete lock.targets[rows[0].target];
    assert.throws(() => engineLockRows(lock, packaged), /Missing/);
  }
});
