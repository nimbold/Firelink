import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('all Usenet commands reach their generated Tauri handler', () => {
  const native = fs.readFileSync(new URL('../src-tauri/src/lib.rs', import.meta.url), 'utf8');
  const ipc = fs.readFileSync(new URL('../src/ipc.ts', import.meta.url), 'utf8');
  const commands = ['get_usenet_settings', 'save_usenet_settings', 'save_remote_usenet_settings', 'import_nzb', 'manage_nzbget', 'external_nzbget'];
  const handler = native.match(/let usenet_handler:[^;]*?generate_handler!\[([^\]]+)\]/)?.[1];
  const routing = native.match(/"get_usenet_settings"([^=]*)=> usenet_handler\(invoke\)/)?.[0];
  for (const name of commands) {
    assert.ok(ipc.includes(`  ${name}:`), name);
    assert.ok(handler?.includes(`::${name},`), name);
    assert.ok(routing?.includes(`"${name}"`), name);
  }
});

test('optional engine sizes are available offline for every target', () => {
  const lock = JSON.parse(fs.readFileSync(new URL('../nzbget-engine.lock.json', import.meta.url)));
  assert.deepEqual(Object.keys(lock.archiveBytes).sort(), Object.keys(lock.targets).sort());
  for (const size of Object.values(lock.archiveBytes)) assert.ok(size > 0 && size <= 32 * 1024 * 1024);
});

test('optional NZBGet publish workflow verifies signatures and publishes non-latest releases', () => {
  const workflow = fs.readFileSync(new URL('../.github/workflows/optional-nzbget.yml', import.meta.url), 'utf8');
  assert.match(workflow, /publish_release:/);
  assert.match(workflow, /concurrency:\s*\n\s*group:\s*optional-nzbget-publish/);
  assert.match(workflow, /TAURI_SIGNING_PRIVATE_KEY_PATH=/);
  assert.match(workflow, /node scripts\/release-updater-manifest\.js --verify-file/);
  assert.match(workflow, /--latest=false/);
  assert.match(workflow, /--verify-release/);
});
