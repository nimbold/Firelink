import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyCi } from './ci-scope.mjs';

const primary = ['24.24.0'];
const supported = ['24.24.0', '22.24.0', '26.15.1'];

test('docs-only changes skip native builds while keeping the primary checks', () => {
  assert.deepEqual(classifyCi('push', ['README.md', 'scripts/aria2/README.md']), {
    desktop: false, audit: false, nodes: primary,
  });
});

test('app and package changes retain the desktop matrix', () => {
  for (const changed of ['src/App.tsx', 'src-tauri/src/lib.rs', 'scripts/aria2/firelink.patch', 'THIRD_PARTY_NOTICES.md', 'Extensions/Browser']) {
    assert.deepEqual(classifyCi('pull_request', ['README.md', changed]), {
      desktop: true, audit: false, nodes: primary,
    });
  }
});

test('dependency and tooling changes run the corresponding extra checks', () => {
  for (const file of ['src-tauri/Cargo.lock', 'src-tauri/Cargo.toml', '.cargo/audit.toml', 'rust-toolchain.toml']) {
    assert.deepEqual(classifyCi('push', [file]), { desktop: true, audit: true, nodes: primary });
  }
  for (const file of ['package-lock.json', 'package.json', '.npmrc', 'vite.config.ts', 'scripts/engine-download.js', 'scripts/nested/check.mjs']) {
    assert.deepEqual(classifyCi('push', [file]), { desktop: true, audit: false, nodes: supported });
  }
  assert.deepEqual(classifyCi('pull_request', ['.github/workflows/ci.yml']), {
    desktop: true, audit: true, nodes: supported,
  });
});

test('scheduled checks cover the advisory database and compatibility lines', () => {
  assert.deepEqual(classifyCi('schedule', null), {
    desktop: false, audit: true, nodes: ['22.24.0', '26.15.1'],
  });
});

test('manual runs and unavailable change history run the full CI suite', () => {
  for (const event of ['workflow_dispatch', 'push', 'pull_request']) {
    assert.deepEqual(classifyCi(event, null), { desktop: true, audit: true, nodes: supported });
  }
});
