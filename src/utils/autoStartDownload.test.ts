import { describe, expect, it, vi } from 'vitest';
import type { DownloadItem } from '../bindings/DownloadItem';
import type { MetadataResponse } from '../bindings/MetadataResponse';
import type { TorrentMetadata } from '../bindings/TorrentMetadata';
import type { DownloadDraft, ExtensionDownloadRequest } from '../store/useDownloadStore';
import { useSettingsStore, type SettingsState } from '../store/useSettingsStore';
import {
  executeAutoStartExtensionDownload,
  isEligibleForAutoStart,
  type AutoStartDependencies
} from './autoStartDownload';

vi.mock('@tauri-apps/api/path', () => ({
  homeDir: vi.fn(async () => '/Users/tester'),
  join: vi.fn(async (...parts: string[]) => parts.join('/').replace(/\/+/g, '/'))
}));

const makeRequest = (overrides: Partial<ExtensionDownloadRequest> = {}): ExtensionDownloadRequest => ({
  request_id: 'a'.repeat(32),
  urls: ['https://example.com/files/archive.zip'],
  referer: 'https://example.com/downloads',
  silent: true,
  filename: 'archive.zip',
  headers: 'User-Agent: TestBrowser/1.0',
  cookies: 'session=abc',
  cookie_scopes: [{ url: 'https://example.com/files/archive.zip', cookies: 'session=abc' }],
  media: false,
  torrent: false,
  batch: false,
  batch_name: null,
  ...overrides
});

const makeSettings = (overrides: Partial<SettingsState> = {}): SettingsState => ({
  ...useSettingsStore.getState(),
  baseDownloadFolder: '/Users/tester/Downloads',
  categorySubfoldersEnabled: true,
  categorySubfolders: {
    Musics: 'Musics',
    Movies: 'Movies',
    Compressed: 'Compressed',
    Documents: 'Documents',
    Pictures: 'Pictures',
    Applications: 'Applications',
    Torrents: 'Torrents',
    Other: 'Other'
  },
  categoryDirectoryOverrides: {},
  rememberLastUsedDownloadDirectory: false,
  lastUsedDownloadDirectory: null,
  perServerConnections: 8,
  customUserAgent: '',
  autoStartDownloads: true,
  askWhereToSaveEachFile: false,
  keychainAccessReady: true,
  keychainPromptDismissed: false,
  siteLogins: [],
  setShowKeychainModal: vi.fn(),
  ...overrides
});

const makeDeps = (overrides: Partial<AutoStartDependencies> = {}): AutoStartDependencies => {
  const settings = makeSettings();
  const downloads: DownloadItem[] = [];
  return {
    getSettings: () => settings,
    getDownloads: () => downloads,
    getPlatformOs: vi.fn(async () => 'macos'),
    getProxyArgs: vi.fn(async () => null),
    getSiteLogin: vi.fn(() => null),
    getKeychainPassword: vi.fn(async () => null),
    fetchMetadata: vi.fn(async (): Promise<MetadataResponse> => ({
      url: 'https://example.com/files/archive.zip',
      filename: 'archive.zip',
      size: '10 MB',
      size_bytes: 10 * 1024 * 1024,
      resumable: true
    })),
    inspectTorrent: vi.fn(async () => ({
      name: 'ubuntu.iso',
      infoHash: '0123456789abcdef0123456789abcdef01234567',
      totalBytes: 2_000_000_000,
      files: [{ index: 1, path: 'ubuntu.iso', length: 2_000_000_000 }],
      torrentPath: '/tmp/cached.torrent',
      isPrivate: false,
      webSeeds: []
    })),
    copyTorrentMetadata: vi.fn(async ({ targetId }) => `/tmp/managed/${targetId}.torrent`),
    removeTorrentMetadata: vi.fn(async () => undefined),
    inspectDownloadTarget: vi.fn(async () => ({ kind: 'missing' as const })),
    addDownload: vi.fn(async () => true),
    createId: () => 'auto-download-id',
    metadataTimeoutMs: 500,
    torrentInspectTimeoutMs: 500,
    ...overrides
  };
};

describe('isEligibleForAutoStart', () => {
  it('requires autoStartDownloads enabled and askWhereToSaveEachFile disabled', () => {
    const request = makeRequest();
    expect(isEligibleForAutoStart(request, { autoStartDownloads: false, askWhereToSaveEachFile: false })).toBe(false);
    expect(isEligibleForAutoStart(request, { autoStartDownloads: true, askWhereToSaveEachFile: true })).toBe(false);
    expect(isEligibleForAutoStart(request, { autoStartDownloads: true, askWhereToSaveEachFile: false })).toBe(true);
  });

  it('rejects manual captures, media, playlists, manifests, batches, and invalid schemes', () => {
    const enabled = { autoStartDownloads: true, askWhereToSaveEachFile: false };
    expect(isEligibleForAutoStart(makeRequest({ silent: false }), enabled)).toBe(false);
    expect(isEligibleForAutoStart(makeRequest({ media: true }), enabled)).toBe(false);
    expect(isEligibleForAutoStart(makeRequest({ batch: true }), enabled)).toBe(false);
    expect(isEligibleForAutoStart(makeRequest({
      urls: ['https://example.com/1.zip', 'https://example.com/2.zip']
    }), enabled)).toBe(false);
    expect(isEligibleForAutoStart(makeRequest({
      urls: ['https://cdn.example.com/stream/master.m3u8']
    }), enabled)).toBe(false);
    expect(isEligibleForAutoStart(makeRequest({
      urls: ['javascript:alert(1)']
    }), enabled)).toBe(false);
    expect(isEligibleForAutoStart(makeRequest({ nzb: true }), enabled)).toBe(false);
    expect(isEligibleForAutoStart(makeRequest({
      urls: ['https://indexer.example/get?id=1'],
      filename: 'release.nzb'
    }), enabled)).toBe(false);
    expect(isEligibleForAutoStart(makeRequest({
      urls: ['https://indexer.example/releases/distro.nzb'],
      filename: null
    }), enabled)).toBe(false);
    expect(isEligibleForAutoStart(makeRequest({
      urls: ['file:///etc/passwd']
    }), enabled)).toBe(false);
    expect(isEligibleForAutoStart(makeRequest({
      urls: ['sftp://example.com/secret.bin']
    }), enabled)).toBe(false);
  });

  it('accepts single silent torrent and magnet captures', () => {
    const enabled = { autoStartDownloads: true, askWhereToSaveEachFile: false };
    expect(isEligibleForAutoStart(makeRequest({
      urls: ['magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Ubuntu'],
      torrent: true
    }), enabled)).toBe(true);
    expect(isEligibleForAutoStart(makeRequest({
      urls: ['/tmp/cache/ubuntu.torrent'],
      torrent: true,
      torrent_path: '/tmp/cache/ubuntu.torrent'
    }), enabled)).toBe(true);
  });
});

describe('executeAutoStartExtensionDownload', () => {
  it('starts an eligible HTTP capture with probed metadata, headers, and scoped cookies', async () => {
    const addedDrafts: DownloadDraft[] = [];
    const deps = makeDeps({
      addDownload: vi.fn(async (draft) => {
        addedDrafts.push(draft);
        return true;
      })
    });

    const result = await executeAutoStartExtensionDownload(makeRequest(), deps);

    expect(result).toEqual({
      outcome: 'started',
      id: 'auto-download-id',
      fileName: 'archive.zip'
    });
    expect(addedDrafts).toHaveLength(1);
    expect(addedDrafts[0]).toMatchObject({
      id: 'auto-download-id',
      url: 'https://example.com/files/archive.zip',
      fileName: 'archive.zip',
      category: 'Compressed',
      connections: 8,
      headers: 'Referer: https://example.com/downloads\nUser-Agent: TestBrowser/1.0',
      cookies: 'session=abc',
      resumable: true,
      sizeBytes: 10 * 1024 * 1024,
      isMedia: false,
      isTorrent: false
    });
  });

  it('auto-renames when the target already exists on disk or in completed downloads', async () => {
    const addedDrafts: DownloadDraft[] = [];
    const inspectDownloadTarget = vi.fn(async (targetPath: string) => {
      if (targetPath.endsWith('/archive.zip')) {
        return { kind: 'regularFile' as const, fingerprint: 'fp-1' };
      }
      if (targetPath.endsWith('/archive (1).zip')) {
        return { kind: 'missing' as const, ownedBy: 'other-download' };
      }
      return { kind: 'missing' as const };
    });
    const deps = makeDeps({
      inspectDownloadTarget,
      addDownload: vi.fn(async (draft) => {
        addedDrafts.push(draft);
        return true;
      })
    });

    const result = await executeAutoStartExtensionDownload(makeRequest(), deps);

    expect(result).toEqual({
      outcome: 'started',
      id: 'auto-download-id',
      fileName: 'archive (2).zip'
    });
    expect(addedDrafts[0].fileName).toBe('archive (2).zip');
  });

  it('falls back to Add window on active URL duplicate', async () => {
    const addDownload = vi.fn(async () => true);
    const deps = makeDeps({
      getDownloads: () => [{
        id: 'existing-1',
        url: 'https://example.com/files/archive.zip',
        fileName: 'archive.zip',
        status: 'downloading',
        category: 'Compressed',
        queueId: 'default',
        dateAdded: '2026-12-20T00:00:00.000Z'
      }],
      addDownload
    });

    const result = await executeAutoStartExtensionDownload(makeRequest(), deps);

    expect(result).toEqual({ outcome: 'fallback', reason: 'active-duplicate' });
    expect(addDownload).not.toHaveBeenCalled();
  });

  it('falls back to Add window when fetch_metadata reports SSRF blocked', async () => {
    const addDownload = vi.fn(async () => true);
    const deps = makeDeps({
      fetchMetadata: vi.fn(async () => {
        throw new Error('SSRF blocked: private address');
      }),
      addDownload
    });

    const result = await executeAutoStartExtensionDownload(makeRequest(), deps);

    expect(result).toEqual({ outcome: 'fallback', reason: 'ssrf-blocked' });
    expect(addDownload).not.toHaveBeenCalled();
  });

  it('falls back to browser-suggested filename when metadata probe times out', async () => {
    const addedDrafts: DownloadDraft[] = [];
    const deps = makeDeps({
      fetchMetadata: vi.fn(() => new Promise<MetadataResponse>(() => {})),
      metadataTimeoutMs: 25,
      addDownload: vi.fn(async (draft) => {
        addedDrafts.push(draft);
        return true;
      })
    });

    const result = await executeAutoStartExtensionDownload(makeRequest({ filename: 'report.pdf' }), deps);

    expect(result).toEqual({
      outcome: 'started',
      id: 'auto-download-id',
      fileName: 'report.pdf'
    });
    expect(addedDrafts[0].category).toBe('Documents');
  });

  it('prompts Keychain consent and falls back when a matching site login needs Keychain access', async () => {
    const setShowKeychainModal = vi.fn();
    const settings = makeSettings({
      keychainAccessReady: false,
      keychainPromptDismissed: false,
      setShowKeychainModal
    });
    const deps = makeDeps({
      getSettings: () => settings,
      getSiteLogin: vi.fn(() => ({ id: 'login-1', username: 'alice' }))
    });

    const result = await executeAutoStartExtensionDownload(makeRequest(), deps);

    expect(result).toEqual({ outcome: 'fallback', reason: 'keychain-required' });
    expect(setShowKeychainModal).toHaveBeenCalledWith(true);
  });

  it('auto-starts a cached .torrent capture and cleans up the extension staging cache after commit', async () => {
    const addedDrafts: DownloadDraft[] = [];
    const removeTorrentMetadata = vi.fn(async () => undefined);
    const deps = makeDeps({
      removeTorrentMetadata,
      addDownload: vi.fn(async (draft) => {
        addedDrafts.push(draft);
        return true;
      })
    });

    const result = await executeAutoStartExtensionDownload(makeRequest({
      request_id: 'b'.repeat(32),
      urls: ['/tmp/stage/ubuntu.torrent'],
      torrent: true,
      torrent_path: '/tmp/stage/ubuntu.torrent',
      filename: 'ubuntu.torrent'
    }), deps);

    expect(result).toEqual({
      outcome: 'started',
      id: 'auto-download-id',
      fileName: 'ubuntu.iso'
    });
    expect(addedDrafts[0]).toMatchObject({
      isTorrent: true,
      url: 'torrent:0123456789abcdef0123456789abcdef01234567',
      torrentPath: '/tmp/managed/auto-download-id.torrent',
      torrentInfoHash: '0123456789abcdef0123456789abcdef01234567',
      category: 'Torrents'
    });
    expect(removeTorrentMetadata).toHaveBeenCalledWith('b'.repeat(32));
  });

  it('preserves the extension staging .torrent cache when falling back on duplicate torrent infoHash', async () => {
    const removeTorrentMetadata = vi.fn(async () => undefined);
    const deps = makeDeps({
      removeTorrentMetadata,
      getDownloads: () => [{
        id: 'existing-torrent',
        url: 'torrent:0123456789abcdef0123456789abcdef01234567',
        fileName: 'ubuntu.iso',
        status: 'downloading',
        category: 'Torrents',
        queueId: 'default',
        dateAdded: '2026-12-20T00:00:00.000Z',
        isTorrent: true,
        torrentInfoHash: '0123456789abcdef0123456789abcdef01234567'
      }]
    });

    const result = await executeAutoStartExtensionDownload(makeRequest({
      request_id: 'c'.repeat(32),
      urls: ['/tmp/stage/ubuntu.torrent'],
      torrent: true,
      torrent_path: '/tmp/stage/ubuntu.torrent'
    }), deps);

    expect(result).toEqual({ outcome: 'fallback', reason: 'active-duplicate' });
    expect(removeTorrentMetadata).not.toHaveBeenCalled();
  });

  it('auto-starts a magnet capture directly without blocking on inspect_torrent', async () => {
    const inspectTorrent = vi.fn();
    const addedDrafts: DownloadDraft[] = [];
    const deps = makeDeps({
      inspectTorrent,
      addDownload: vi.fn(async (draft) => {
        addedDrafts.push(draft);
        return true;
      })
    });

    const magnet = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Fedora%20ISO';
    const result = await executeAutoStartExtensionDownload(makeRequest({
      urls: [magnet],
      filename: null,
      torrent: true
    }), deps);

    expect(result).toEqual({
      outcome: 'started',
      id: 'auto-download-id',
      fileName: 'Fedora ISO'
    });
    expect(inspectTorrent).not.toHaveBeenCalled();
    expect(addedDrafts[0]).toMatchObject({
      url: magnet,
      isTorrent: true,
      torrentInfoHash: '0123456789abcdef0123456789abcdef01234567',
      category: 'Torrents'
    });
  });

  it('uses remembered lastUsedDownloadDirectory when enabled and expands tilde for collision checks', async () => {
    const addedDrafts: DownloadDraft[] = [];
    const settings = makeSettings({
      rememberLastUsedDownloadDirectory: true,
      lastUsedDownloadDirectory: '~/Downloads/Drop'
    });
    const deps = makeDeps({
      getSettings: () => settings,
      getDownloads: () => [{
        id: 'completed-1',
        url: 'https://other.example.com/archive.zip',
        fileName: 'archive.zip',
        destination: '/Users/tester/Downloads/Drop',
        status: 'completed',
        category: 'Compressed',
        queueId: 'default',
        dateAdded: '2026-12-20T00:00:00.000Z'
      }],
      addDownload: vi.fn(async (draft) => {
        addedDrafts.push(draft);
        return true;
      })
    });

    const result = await executeAutoStartExtensionDownload(makeRequest(), deps);

    expect(result).toEqual({
      outcome: 'started',
      id: 'auto-download-id',
      fileName: 'archive (1).zip'
    });
    expect(addedDrafts[0].destination).toBe('/Users/tester/Downloads/Drop');
  });

  it('fails closed to Add window when system proxy resolution throws in HTTP auto-start', async () => {
    const fetchMetadata = vi.fn();
    const addDownload = vi.fn();
    const deps = makeDeps({
      getProxyArgs: vi.fn(async () => {
        throw new Error('System proxy unavailable');
      }),
      fetchMetadata,
      addDownload
    });

    const result = await executeAutoStartExtensionDownload(makeRequest(), deps);

    expect(result).toEqual({ outcome: 'fallback', reason: 'proxy-error' });
    expect(fetchMetadata).not.toHaveBeenCalled();
    expect(addDownload).not.toHaveBeenCalled();
  });

  it('cleans up late-resolving temporary .torrent cache after inspect_torrent times out', async () => {
    let resolveInspect!: (value: TorrentMetadata) => void;
    const removeTorrentMetadata = vi.fn(async () => undefined);
    const deps = makeDeps({
      inspectTorrent: vi.fn(() => new Promise<TorrentMetadata>(resolve => { resolveInspect = resolve; })),
      removeTorrentMetadata,
      torrentInspectTimeoutMs: 15
    });

    const result = await executeAutoStartExtensionDownload(makeRequest({
      urls: ['https://example.com/distro.torrent'],
      torrent: true,
      torrent_path: undefined,
      filename: 'distro.torrent'
    }), deps);

    expect(result).toEqual({ outcome: 'fallback', reason: 'torrent-inspect-failed' });
    removeTorrentMetadata.mockClear();

    resolveInspect({
      name: 'distro.iso',
      infoHash: '0123456789abcdef0123456789abcdef01234567',
      totalBytes: 1_000_000,
      files: [{ index: 1, path: 'distro.iso', length: 1_000_000 }],
      torrentPath: '/tmp/auto-auto-download-id.torrent'
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(removeTorrentMetadata).toHaveBeenCalledWith('auto-auto-download-id');
  });

  it('aborts cleanly without surfacing fallback or leaking torrent cache when isShuttingDown flips during probes', async () => {
    let shuttingDown = false;
    let resolveInspect!: (value: TorrentMetadata) => void;
    const removeTorrentMetadata = vi.fn(async () => undefined);
    const addDownload = vi.fn(async () => true);

    const immediateDeps = makeDeps({
      isShuttingDown: () => true,
      addDownload
    });
    await expect(executeAutoStartExtensionDownload(makeRequest(), immediateDeps))
      .resolves.toEqual({ outcome: 'shutdown-aborted' });
    expect(addDownload).not.toHaveBeenCalled();

    const inflightDeps = makeDeps({
      isShuttingDown: () => shuttingDown,
      inspectTorrent: vi.fn(() => new Promise<TorrentMetadata>(resolve => { resolveInspect = resolve; })),
      removeTorrentMetadata,
      addDownload,
      torrentInspectTimeoutMs: 500
    });
    const pending = executeAutoStartExtensionDownload(makeRequest({
      urls: ['https://example.com/shutdown-race.torrent'],
      torrent: true,
      torrent_path: undefined,
      filename: 'shutdown-race.torrent'
    }), inflightDeps);

    await Promise.resolve();
    await Promise.resolve();
    shuttingDown = true;
    resolveInspect({
      name: 'shutdown-race.iso',
      infoHash: '0123456789abcdef0123456789abcdef01234567',
      totalBytes: 1_000_000,
      files: [{ index: 1, path: 'shutdown-race.iso', length: 1_000_000 }],
      torrentPath: '/tmp/auto-auto-download-id.torrent'
    });

    await expect(pending).resolves.toEqual({ outcome: 'shutdown-aborted' });
    expect(addDownload).not.toHaveBeenCalled();
    expect(removeTorrentMetadata).toHaveBeenCalledWith('auto-auto-download-id');
  });
});
