import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  assertPayloadManifestProvenance,
  assertQuickJsDigest,
  buildPayloadProvenance,
  readAndValidatePayloadManifest,
} from './engine-payload-manifest.js';
import { sha256 } from './engine-payload-integrity.js';

const TARGET = 'x86_64-unknown-linux-gnu';
const SOURCES = {
  'yt-dlp': {
    version: '2026.08.19',
    url: 'https://example.invalid/yt-dlp.zip',
    sha256: 'a'.repeat(64),
  },
  quickjs: {
    version: '0.19.0',
    url: 'https://example.invalid/qjs',
    sha256: crypto.createHash('sha256').update('quickjs').digest('hex'),
  },
  ffmpeg: {
    version: '9.1',
    url: 'https://example.invalid/ffmpeg.tar.xz',
    sha256: 'c'.repeat(64),
    buildFromSource: true,
    libxml2: {
      version: '2.15.4',
      url: 'https://example.invalid/libxml2.tar.xz',
      sha256: '1'.repeat(64),
    },
  },
  aria2c: {
    version: '1.37.0-firelink-native-dns-v1',
    url: 'https://example.invalid/aria2.tar.xz',
    sha256: 'd'.repeat(64),
    buildFromSource: true,
    patchSha256: 'e'.repeat(64),
    openssl: {
      version: '3.5.10',
      url: 'https://example.invalid/openssl.tar.gz',
      sha256: '3'.repeat(64),
    },
    allocationTelemetry: true,
    firelinkRouteContract: {
      revision: 'firelink-native-dns-v1',
      dnsResolver: 'native-async',
      networkTargetPolicy: 'firelink-v1',
      networkTargetPolicyDigest: 'sha256:test',
    },
  },
};

function createPayload() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firelink-engine-manifest-'));
  const file = path.join(root, 'aria2c');
  fs.writeFileSync(file, 'verified engine');
  const quickjs = `quickjs-${TARGET}`;
  fs.writeFileSync(path.join(root, quickjs), 'quickjs');
  const manifest = {
    schemaVersion: 1,
    target: TARGET,
    generatedFrom: buildPayloadProvenance(SOURCES),
    files: { aria2c: sha256(file), [quickjs]: SOURCES.quickjs.sha256 },
  };
  fs.writeFileSync(path.join(root, 'payload-manifest.json'), `${JSON.stringify(manifest)}\n`);
  return { root, manifest };
}

test('payload manifest validation binds files and source provenance', () => {
  const { root, manifest } = createPayload();
  try {
    assert.deepEqual(readAndValidatePayloadManifest(root, SOURCES, TARGET), manifest);
    assert.doesNotThrow(() => assertPayloadManifestProvenance(manifest, SOURCES, TARGET));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Linux FFmpeg provenance includes the pinned XML parser source', () => {
  const { root, manifest } = createPayload();
  try {
    const updated = structuredClone(SOURCES);
    updated.ffmpeg.libxml2.sha256 = '2'.repeat(64);
    assert.throws(() => assertPayloadManifestProvenance(manifest, updated, TARGET), /provenance mismatch/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Linux Aria2 provenance includes the pinned OpenSSL source', () => {
  const { root, manifest } = createPayload();
  try {
    const updated = structuredClone(SOURCES);
    updated.aria2c.openssl.sha256 = '4'.repeat(64);
    assert.throws(() => assertPayloadManifestProvenance(manifest, updated, TARGET), /provenance mismatch/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('payload manifest validation rejects changed provenance and path traversal', () => {
  const { root, manifest } = createPayload();
  try {
    const changed = { ...manifest, generatedFrom: { ...manifest.generatedFrom } };
    changed.generatedFrom.aria2c = {
      ...changed.generatedFrom.aria2c,
      patchSha256: 'f'.repeat(64),
    };
    fs.writeFileSync(path.join(root, 'payload-manifest.json'), JSON.stringify(changed));
    assert.throws(
      () => readAndValidatePayloadManifest(root, SOURCES, TARGET),
      /provenance mismatch/,
    );

    const traversal = {
      ...manifest,
      files: { '../outside': '0'.repeat(64) },
    };
    fs.writeFileSync(path.join(root, 'payload-manifest.json'), JSON.stringify(traversal));
    assert.throws(
      () => readAndValidatePayloadManifest(root, SOURCES, TARGET),
      /escapes its root|files do not match/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Windows QuickJS must match the raw executable pin at its packaged name', () => {
  const target = 'x86_64-pc-windows-msvc';
  const name = `quickjs-${target}.exe`;
  assert.doesNotThrow(() => assertQuickJsDigest({ [name]: SOURCES.quickjs.sha256 }, SOURCES, target));
  for (const files of [{}, { [name]: 'a'.repeat(64) }, { [`quickjs-${target}`]: SOURCES.quickjs.sha256 }]) {
    assert.throws(() => assertQuickJsDigest(files, SOURCES, target), /QuickJS executable does not match/);
  }
});
