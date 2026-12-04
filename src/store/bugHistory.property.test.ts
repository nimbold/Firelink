import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as ipc from '../ipc';
import {
  resetDownloadStoreModuleStateForTests,
  useDownloadStore
} from './useDownloadStore';

vi.mock('../ipc', () => ({
  invokeCommand: vi.fn(),
  listenEvent: vi.fn().mockResolvedValue(() => {})
}));

vi.mock('../utils/logger', () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
}));

vi.mock('@tauri-apps/api/path', () => ({
  homeDir: vi.fn().mockResolvedValue('/Users/test'),
  join: vi.fn(async (...parts: string[]) => parts.join('/'))
}));

vi.mock('./useSettingsStore', () => ({
  useSettingsStore: {
    getState: vi.fn(() => ({
      proxyMode: 'none',
      siteLogins: [],
      defaultDownloadDir: '/Users/test/Downloads',
      mediaCookieSource: 'none'
    }))
  }
}));

function makePrng(seed = 0x5555666677778888n) {
  let state = seed;
  return () => {
    state ^= state << 13n;
    state ^= state >> 7n;
    state ^= state << 17n;
    return Number(state & 0xffffffffn);
  };
}

describe('bug-history property tests (extension handoff boundary)', () => {
  beforeEach(() => {
    resetDownloadStoreModuleStateForTests();
    vi.mocked(ipc.invokeCommand).mockResolvedValue(null as any);
  });

  it('prop: every handleExtensionDownload (even silent + media) routes to Add modal and strips media cookies/sensitive headers', async () => {
    const nextRand = makePrng();
    const directMediaManifests = [
      'https://cdn.example/live/playlist.m3u8?token=abc',
      'https://cdn.example/dash/manifest.mpd#frag'
    ];
    const unsafeHeaders = [
      'Cookie: sid=secret_cookie',
      'Authorization: Bearer secret_bearer',
      'Proxy-Authorization: Basic dXNlcjpwYXNz',
      'X-Custom-Secret: xyz'
    ];
    const safeHeaders = ['User-Agent: FirelinkTest/1.0', 'Accept-Language: en-US'];

    for (let i = 0; i < 100; i++) {
      useDownloadStore.setState({
        downloads: [],
        isAddModalOpen: false,
        pendingAddUrls: '',
        pendingAddMediaUrls: [],
        pendingAddRequestContexts: {}
      });

      const silent = nextRand() % 2 === 0;
      const explicitMedia = nextRand() % 2 === 0;
      const url = explicitMedia
        ? `https://example.com/watch/${i}`
        : directMediaManifests[nextRand() % directMediaManifests.length];

      await useDownloadStore.getState().handleExtensionDownload({
        urls: [url],
        referer: 'https://media.example/page',
        silent,
        filename: `clip_${i}.mp4`,
        headers: `${unsafeHeaders[nextRand() % unsafeHeaders.length]}\n${safeHeaders[nextRand() % safeHeaders.length]}`,
        cookies: `session=secret_${i}`,
        cookie_scopes: [{ url: 'https://media.example/', cookies: `scoped=secret_${i}` }],
        media: explicitMedia,
        torrent: false,
        batch: false,
        batch_name: null
      });

      const state = useDownloadStore.getState();
      expect(state.downloads).toHaveLength(0);
      expect(state.isAddModalOpen).toBe(true);

      const ctx = state.pendingAddRequestContexts[url];
      expect(ctx).toBeDefined();
      expect(ctx.cookies).toBe('');
      expect(ctx.headers.toLowerCase()).not.toContain('cookie:');
      expect(ctx.headers.toLowerCase()).not.toContain('authorization:');
      expect(ctx.headers.toLowerCase()).not.toContain('x-custom-secret:');
    }
  });
});
