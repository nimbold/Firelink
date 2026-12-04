import { describe, it, expect } from 'vitest';
import {
  moveSelectedBlockToIndex,
  targetIndexForBoundary,
  targetIndexForDesiredOrder
} from './queueOrdering';
import {
  canPauseDownload,
  canRedownload,
  canStartDownload,
  countDownloadActions,
  formatDownloadActionCount,
  getPauseResumeAction,
  isIdentityLocked,
  isTransferLocked
} from './downloadActions';
import { summarizeDownloads } from './downloadSummary';
import { copyTorrentFilePath } from './torrentFilePath';
import {
  PROPERTIES_URL_PREVIEW_MAX_LENGTH,
  shouldOfferPropertiesUrlExpansion,
  shouldResetPropertiesUrlExpansion
} from './propertiesUrl';
import type { DownloadStatus } from '../bindings/DownloadStatus';
import type { DownloadItem } from '../bindings/DownloadItem';

function makePrng(seed = 0x9e3779b97f4a7c15n) {
  let state = seed;
  return () => {
    state ^= state << 13n;
    state ^= state >> 7n;
    state ^= state << 17n;
    return Number(state & 0xffffffffn);
  };
}

const ALL_STATUSES: DownloadStatus[] = [
  'ready',
  'staged',
  'queued',
  'downloading',
  'paused',
  'completed',
  'failed',
  'seeding',
  'waitingToSeed',
  'processing',
  'verifying',
  'retrying',
  'moving'
];

describe('bug-history property tests (utils)', () => {
  it('prop: moveSelectedBlockToIndex is a strict bijection and preserves relative order of unselected & selected', () => {
    const nextRand = makePrng(0x123456789abcdef1n);
    for (let trial = 0; trial < 500; trial++) {
      const len = (nextRand() % 12) + 1;
      const items = Array.from({ length: len }, (_, i) => ({ id: `item-${i}` }));
      const selected = new Set<string>();
      for (const item of items) {
        if (nextRand() % 2 === 0) selected.add(item.id);
      }
      const rawTarget = (nextRand() % (len + 4)) - 2;
      const boundary = nextRand() % (len + 1);
      const targetFromBoundary = targetIndexForBoundary(items, selected, boundary);
      const moved = moveSelectedBlockToIndex(items, selected, rawTarget);

      expect(moved).toHaveLength(items.length);
      expect(moved.map(i => i.id).sort()).toEqual(items.map(i => i.id).sort());

      const unselectedBefore = items.filter(i => !selected.has(i.id)).map(i => i.id);
      const unselectedAfter = moved.filter(i => !selected.has(i.id)).map(i => i.id);
      expect(unselectedAfter).toEqual(unselectedBefore);

      const selectedBefore = items.filter(i => selected.has(i.id)).map(i => i.id);
      const selectedAfter = moved.filter(i => selected.has(i.id)).map(i => i.id);
      expect(selectedAfter).toEqual(selectedBefore);

      expect(targetFromBoundary).toBeGreaterThanOrEqual(0);
      expect(targetFromBoundary).toBeLessThanOrEqual(unselectedBefore.length);
      const roundTrip = targetIndexForDesiredOrder(items, selected, moved);
      expect(roundTrip).toBeGreaterThanOrEqual(0);
      expect(roundTrip).toBeLessThanOrEqual(unselectedBefore.length);
    }
  });

  it('prop: downloadActions predicates preserve terminal, lock, and bulk-count invariants across all statuses', () => {
    const nextRand = makePrng(0xabcdef0123456789n);
    for (const status of ALL_STATUSES) {
      if (status === 'completed') {
        expect(canStartDownload(status)).toBe(false);
        expect(canPauseDownload(status)).toBe(false);
        expect(getPauseResumeAction(status)).toBeNull();
        expect(isIdentityLocked(status)).toBe(true);
        expect(isTransferLocked(status)).toBe(false);
      }
      if (canPauseDownload(status)) {
        expect(getPauseResumeAction(status)).toBe('pause');
      }
      if (isTransferLocked(status)) {
        expect(isIdentityLocked(status)).toBe(true);
      }
      if (status === 'completed' || status === 'failed' || status === 'paused') {
        expect(canRedownload(status)).toBe(true);
      }
    }

    for (let trial = 0; trial < 200; trial++) {
      const count = nextRand() % 120;
      const list = Array.from({ length: count }, () => ({
        status: ALL_STATUSES[nextRand() % ALL_STATUSES.length]
      }));
      const counts = countDownloadActions(list);
      expect(counts.pause).toBe(list.filter(d => canPauseDownload(d.status)).length);
      expect(counts.resume).toBe(list.filter(d => canStartDownload(d.status)).length);
      const badge = formatDownloadActionCount(counts.pause);
      expect(counts.pause > 99 ? badge === '99+' : badge === String(counts.pause)).toBe(true);
    }
  });

  it('prop: summarizeDownloads never produces NaN/negative totals and respects non-final media size_is_final', () => {
    const nextRand = makePrng(0x0fedcba987654321n);
    for (let trial = 0; trial < 300; trial++) {
      const n = (nextRand() % 8) + 1;
      const downloads: DownloadItem[] = [];
      const progressMap: Record<string, any> = {};

      for (let i = 0; i < n; i++) {
        const id = `sum-${trial}-${i}`;
        const isMedia = nextRand() % 2 === 0;
        const storedTotal = (nextRand() % 10000) + 100;
        const status = ALL_STATUSES[nextRand() % ALL_STATUSES.length];
        downloads.push({
          id,
          url: `https://example.com/${id}`,
          fileName: `${id}.bin`,
          status,
          category: 'Other',
          dateAdded: '',
          isMedia,
          totalBytes: storedTotal,
          downloadedBytes: status === 'completed' ? storedTotal : nextRand() % storedTotal
        });
        progressMap[id] = {
          id,
          fraction: 0.5,
          speed: '1 MB/s',
          eta: '1s',
          size: '999999 B',
          downloaded_bytes: nextRand() % 5000,
          total_bytes: 999999,
          total_is_estimate: true,
          size_is_final: false
        };
      }

      const summary = summarizeDownloads(downloads, progressMap);
      expect(summary.itemCount).toBe(n);
      if (summary.downloadedBytes !== null) {
        expect(Number.isFinite(summary.downloadedBytes)).toBe(true);
        expect(summary.downloadedBytes).toBeGreaterThanOrEqual(0);
      }
      if (summary.remainingBytes !== null) {
        expect(Number.isFinite(summary.remainingBytes)).toBe(true);
        expect(summary.remainingBytes).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('prop: copyTorrentFilePath preserves exact relative paths and propertiesUrl expansion bounds hold', async () => {
    const nextRand = makePrng(0x777788889999aaaabn);
    for (let i = 0; i < 200; i++) {
      const path = `Folder ${i}/Sub_${nextRand() % 100}/file name (1).mkv`;
      let copied = '';
      await copyTorrentFilePath(path, async text => {
        copied = text;
      });
      expect(copied).toBe(path);

      const urlLen = (nextRand() % 300) + 1;
      const url = `https://example.com/${'a'.repeat(urlLen)}`;
      expect(shouldOfferPropertiesUrlExpansion(url)).toBe(
        url.length > PROPERTIES_URL_PREVIEW_MAX_LENGTH
      );
      expect(shouldResetPropertiesUrlExpansion('id1', 'id1', url, url)).toBe(false);
      expect(shouldResetPropertiesUrlExpansion('id1', 'id2', url, url)).toBe(true);
    }
  });
});
