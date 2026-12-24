import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256 } from './engine-payload-integrity.js';
import { buildPayloadProvenance } from './engine-payload-manifest.js';

test('staging rejects a source replaced during copying and preserves the published payload', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-stage-engines-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const target = 'x86_64-unknown-linux-gnu';
  const source = path.join(root, 'source');
  const output = path.join(root, 'output');
  fs.mkdirSync(source);
  const lock = JSON.parse(fs.readFileSync(new URL('../engine-sources.lock.json', import.meta.url)));
  const files = Object.fromEntries(Object.keys(lock.targets[target]).map(engine => {
    const name = `${engine}-${target}`;
    const file = path.join(source, name);
    fs.writeFileSync(file, engine);
    return [name, sha256(file)];
  }));
  const xmlNotice = 'libxml2-COPYRIGHT.txt';
  fs.writeFileSync(path.join(source, xmlNotice), 'libxml2 license');
  files[xmlNotice] = sha256(path.join(source, xmlNotice));
  const opensslNotice = 'openssl-LICENSE.txt';
  fs.writeFileSync(path.join(source, opensslNotice), 'Apache License 2.0');
  files[opensslNotice] = sha256(path.join(source, opensslNotice));
  // QuickJS is copied verbatim. Pin the synthetic binary in a private lock
  // so this test can exercise the real staging script without downloading it.
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  lock.targets[target].quickjs.sha256 = files[`quickjs-${target}`];
  fs.writeFileSync(path.join(repo, 'engine-sources.lock.json'), JSON.stringify(lock));
  fs.writeFileSync(path.join(repo, 'engines.lock.json'), '{"targets":{}}');
  fs.writeFileSync(path.join(repo, 'package.json'), '{"type":"module"}');
  const scripts = path.join(repo, 'scripts');
  fs.mkdirSync(scripts);
  for (const name of fs.readdirSync(import.meta.dirname)) {
    if (name.endsWith('.js') && !name.endsWith('.node-test.js')) {
      fs.copyFileSync(path.join(import.meta.dirname, name), path.join(scripts, name));
    }
  }
  fs.writeFileSync(path.join(source, 'payload-manifest.json'), JSON.stringify({
    schemaVersion: 1,
    target,
    generatedFrom: buildPayloadProvenance(lock.targets[target]),
    files,
  }));

  const script = path.join(scripts, 'stage-engines.js');
  const env = {
    ...process.env,
    FIRELINK_ENGINE_SOURCE_DIR: source,
    FIRELINK_ENGINE_OUTPUT_ROOT: output,
  };
  const runStage = options => spawnSync(process.execPath, [...options, script, '--target', target], {
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
  const first = runStage([]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(fs.readFileSync(path.join(output, target, xmlNotice), 'utf8'), 'libxml2 license');
  assert.equal(fs.readFileSync(path.join(output, target, opensslNotice), 'utf8'), 'Apache License 2.0');

  // Even a self-consistent manifest must include the private XML and OpenSSL notices.
  const manifestPath = path.join(source, 'payload-manifest.json');
  const original = fs.readFileSync(manifestPath);
  for (const [notice, content, pattern] of [
    [xmlNotice, 'libxml2 license', /Missing required libxml2-COPYRIGHT/],
    [opensslNotice, 'Apache License 2.0', /Missing required openssl-LICENSE/],
  ]) {
    const incomplete = JSON.parse(original);
    delete incomplete.files[notice];
    fs.unlinkSync(path.join(source, notice));
    fs.writeFileSync(manifestPath, JSON.stringify(incomplete));
    assert.match(runStage([]).stderr, pattern);
    assert.equal(fs.readFileSync(path.join(output, target, notice), 'utf8'), content);
    fs.writeFileSync(manifestPath, original);
    fs.writeFileSync(path.join(source, notice), content);
  }

  // A stale cache can carry matching file and manifest hashes but the wrong executable.
  const quickjs = `quickjs-${target}`;
  const stale = JSON.parse(original);
  fs.writeFileSync(path.join(source, quickjs), 'old quickjs');
  stale.files[quickjs] = sha256(path.join(source, quickjs));
  fs.writeFileSync(manifestPath, JSON.stringify(stale));
  const rejected = runStage([]);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /QuickJS executable does not match/);
  assert.equal(fs.readFileSync(path.join(output, target, quickjs), 'utf8'), 'quickjs');
  fs.writeFileSync(path.join(source, quickjs), 'quickjs');
  fs.writeFileSync(manifestPath, original);

  const sourceFfmpeg = path.join(source, `ffmpeg-${target}`);
  const switchSource = `
    import fs from 'node:fs';
    const copyFile = fs.copyFileSync;
    fs.copyFileSync = (source, ...args) => {
      if (source === ${JSON.stringify(sourceFfmpeg)}) fs.writeFileSync(source, 'new generation');
      return copyFile(source, ...args);
    };
  `;
  const second = runStage(['--import', `data:text/javascript,${encodeURIComponent(switchSource)}`]);
  assert.equal(second.status, 1, second.stderr);
  assert.match(second.stderr, /manifest checksum mismatch: ffmpeg-/);
  assert.equal(fs.readFileSync(path.join(output, target, `ffmpeg-${target}`), 'utf8'), 'ffmpeg');
});

test('an explicit incomplete source cannot fall back to host binaries', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'missing-source');
  const script = fileURLToPath(new URL('./stage-engines.js', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--target', 'aarch64-apple-darwin'], {
    env: {
      ...process.env,
      FIRELINK_ENGINE_SOURCE_DIR: source,
      FIRELINK_ENGINE_OUTPUT_ROOT: path.join(root, 'out'),
    },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(source), result.stderr);
  assert.equal(fs.existsSync(path.join(root, 'out')), false);
});
