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
  const notice = 'libxml2-COPYRIGHT.txt';
  fs.writeFileSync(path.join(source, notice), 'libxml2 license');
  files[notice] = sha256(path.join(source, notice));
  fs.writeFileSync(path.join(source, 'payload-manifest.json'), JSON.stringify({
    schemaVersion: 1,
    target,
    generatedFrom: buildPayloadProvenance(lock.targets[target]),
    files,
  }));

  const script = fileURLToPath(new URL('./stage-engines.js', import.meta.url));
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
  assert.equal(fs.readFileSync(path.join(output, target, notice), 'utf8'), 'libxml2 license');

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
