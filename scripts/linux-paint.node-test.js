import test from 'node:test';
import assert from 'node:assert/strict';
import { hasWindowContent } from './linux-paint.js';

test('an empty desktop or a blank webview with a border and title fails readiness', () => {
  const pixels = Buffer.alloc(128 * 80);
  assert.equal(hasWindowContent(pixels, 128, 80), false);
  pixels.fill(255);
  assert.equal(hasWindowContent(pixels, 128, 80), false);
  for (let y = 0; y < 80; y++) {
    pixels[y * 128 + 10] = pixels[y * 128 + 118] = 0;
  }
  for (let x = 20; x < 100; x += 4) pixels[5 * 128 + x] = 0;
  assert.equal(hasWindowContent(pixels, 128, 80), false);
  assert.equal(hasWindowContent(pixels.subarray(1), 128, 80), false);
});

test('multiple separated rows of contrasting glyphs pass in light and dark themes', () => {
  for (const bg of [20, 250]) {
    const pixels = Buffer.alloc(128 * 80, bg);
    for (const y of [5, 17, 65]) {
      for (let x = 8; x < 100; x += 4) pixels[y * 128 + x] = 255 - bg;
    }
    assert.equal(hasWindowContent(pixels, 128, 80), true);
  }
});

test('all Linux package checks require painted X11 and Wayland content with production defaults', async () => {
  const { readFile } = await import('node:fs/promises');
  const read = file => readFile(new URL(file, import.meta.url), 'utf8');
  const release = await read('../.github/workflows/release.yml');
  const native = await read('./verify-linux-packages.js');
  const rendering = await read('./smoke-linux-rendering.sh');
  const smoke = await read('./smoke-packaged-app.js');
  assert.match(release, /smoke-linux-rendering\.sh .*squashfs-root\/AppRun/);
  assert.match(native, /smoke-linux-rendering\.sh/);
  assert.match(rendering, /unset .*WEBKIT_DISABLE_COMPOSITING_MODE .*WEBKIT_DISABLE_DMABUF_RENDERER .*WEBKIT_DMABUF_RENDERER_FORCE_SHM/);
  assert.match(rendering, /XDG_SESSION_TYPE=x11 .*smoke/);
  assert.match(rendering, /GDK_BACKEND=wayland .*smoke/);
  assert.match(rendering, /--assert-linux-paint/);
  assert.doesNotMatch(smoke, /WEBKIT_DISABLE_|WEBKIT_DMABUF_|GDK_BACKEND/);
  assert.match(smoke, /await assertStableReady\(\);[\s\S]*assertLinuxPaint\(\);/);
});

test('a process with a valid ping and readiness log but no window fails the packaged smoke', {
  skip: process.platform === 'win32',
  timeout: 20000,
}, async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const dir = await mkdtemp(join(tmpdir(), 'firelink-no-window-'));
  try {
    // Stub the screen capture utility so tests never read the host display.
    await writeFile(join(dir, 'import'), '#!/usr/bin/env node\nprocess.stdout.write(Buffer.alloc(960 * 600, 255));\n', { mode: 0o700 });
    const executable = join(dir, 'no-window.cjs');
    await writeFile(executable, `#!/usr/bin/env node
const http = require('node:http');
function listen(port) {
  if (port > 6422) process.exit(1);
  http.createServer((request, response) => {
    response.writeHead(200, {
      'x-firelink-server': '1',
      'x-firelink-smoke-process-id': String(process.pid),
    });
    response.end();
    if (process.env.FIRELINK_TEST_NO_FRAME) setTimeout(() => process.exit(0), 500);
  }).once('error', () => listen(port + 1)).listen(port, '127.0.0.1', () => {
    if (process.env.FIRELINK_TEST_NO_FRAME === 'invalid') {
      console.log('app_startup_milestone=gtk_frame_visible');
      console.log('app_startup_milestone=frontend_core_ready total_elapsed_ms=123');
      process.stdout.write('app_startup_milestone=gtk_frame_visible');
      setTimeout(() => console.log('_failed'), 100);
      return;
    }
    console.log('app_startup_milestone=frontend_core_ready total_elapsed_ms=123');
    if (process.env.FIRELINK_TEST_NO_FRAME) return;
    console.log('[2026-12-01][12:34:56][INFO][firelink_lib::renderer] app_startup_milestone=gtk_frame_visible');
  });
}
listen(6412);
`, { mode: 0o700 });
    const harness = fileURLToPath(new URL('./smoke-packaged-app.js', import.meta.url));
    const run = (extra = {}) => promisify(execFile)(process.execPath, [
      harness, '--executable', executable, '--assert-linux-paint', '--stability-ms', '0',
    ], {
      env: { ...process.env, PATH: dir + ':' + process.env.PATH, ...extra },
    });
    await assert.rejects(run({ FIRELINK_TEST_NO_FRAME: '1' }), /GTK never confirmed a painted WebView/);
    await assert.rejects(run({ FIRELINK_TEST_NO_FRAME: 'invalid' }), /GTK never confirmed a painted WebView/);
    await assert.rejects(run(), /isolated display has no visible application content/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
