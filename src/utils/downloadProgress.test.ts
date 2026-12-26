import { describe, expect, it } from 'vitest';
import {
  formatDownloadBytes,
  formatDownloadTotal,
  formatTorrentDuration,
  formatTorrentRatio,
  resolveDownloadFraction,
  resolveDownloadSizeDisplay,
  resolveTorrentSeedRemainingSeconds,
} from './downloadProgress';

describe('download progress size display', () => {
  it('formats byte counts using the binary units used by the download engines', () => {
    expect(formatDownloadBytes(0)).toBe('0 B');
    expect(formatDownloadBytes(1.2 * 1024 ** 3)).toBe('1.20 GB');
  });

  it('keeps estimated totals distinguishable from exact totals', () => {
    expect(resolveDownloadSizeDisplay({
      downloadedBytes: 1.2 * 1024 ** 3,
      totalBytes: 2.4 * 1024 ** 3,
      totalIsEstimate: true,
      fallbackSize: 'Unknown'
    })).toEqual({
      downloaded: '1.20',
      total: '2.40',
      unit: 'GB',
      totalIsEstimate: true,
      fallback: 'Unknown'
    });
  });

  it('converts downloaded bytes into the total size unit', () => {
    expect(resolveDownloadSizeDisplay({
      downloadedBytes: 512 * 1024 ** 2,
      totalBytes: 2 * 1024 ** 3,
      fallbackSize: '2 GB'
    })).toMatchObject({
      downloaded: '0.50',
      total: '2.00',
      unit: 'GB'
    });
  });

  it('formats a completed download using only its total size', () => {
    const display = resolveDownloadSizeDisplay({
      downloadedBytes: 1.2 * 1024 ** 3,
      totalBytes: 2.4 * 1024 ** 3,
      fallbackSize: '2.4 GB'
    });

    expect(formatDownloadTotal(display)).toBe('2.40 GB');
  });
});

describe('resolveDownloadFraction', () => {
  it('reconstructs paused progress from exact persisted byte counters', () => {
    expect(resolveDownloadFraction({
      status: 'paused',
      downloadedBytes: 662 * 1024 ** 2,
      totalBytes: 2.94 * 1024 ** 3,
    })).toBeCloseTo(0.2199, 3);
  });

  it('uses a live fraction when it is available', () => {
    expect(resolveDownloadFraction({
      fraction: 0.37,
      downloadedBytes: 90,
      totalBytes: 100,
      status: 'downloading',
    })).toBe(0.37);
  });

  it('does not infer progress from an estimated media total', () => {
    expect(resolveDownloadFraction({
      fraction: 0,
      downloadedBytes: 900,
      totalBytes: 1000,
      totalIsEstimate: true,
      isMedia: true,
      size: '~1000 B',
      status: 'paused',
    })).toBe(0);
  });

  it('uses a persisted paused media fraction with an estimated total', () => {
    expect(resolveDownloadFraction({
      fraction: 0.169,
      downloadedBytes: 95.7 * 1024 ** 2,
      totalBytes: 566 * 1024 ** 2,
      totalIsEstimate: true,
      isMedia: true,
      size: '~566 MB',
      status: 'paused',
    })).toBe(0.169);
  });

  it('keeps zero at the start and does not divide by an unknown total', () => {
    expect(resolveDownloadFraction({
      downloadedBytes: 0,
      totalBytes: 0,
      status: 'paused',
    })).toBe(0);
    expect(resolveDownloadFraction({
      downloadedBytes: 500,
      status: 'paused',
    })).toBe(0);
  });

  it('shows completed downloads as complete even when volatile fraction was removed', () => {
    expect(resolveDownloadFraction({
      status: 'completed',
      downloadedBytes: 0,
      totalBytes: 100,
    })).toBe(1);
  });

  it('clamps inconsistent exact byte counters', () => {
    expect(resolveDownloadFraction({
      downloadedBytes: 150,
      totalBytes: 100,
      status: 'paused',
    })).toBe(1);
  });

  it('uses explicit 0% fraction during verification without flashing 100%', () => {
    expect(resolveDownloadFraction({
      fraction: 0,
      downloadedBytes: 1000,
      totalBytes: 1000,
      status: 'verifying',
    })).toBe(0);
  });

  it('uses explicit fraction during processing without flashing 100% from completed download bytes', () => {
    expect(resolveDownloadFraction({
      fraction: 0.35,
      downloadedBytes: 1000,
      totalBytes: 1000,
      status: 'processing',
    })).toBe(0.35);
    expect(resolveDownloadFraction({
      fraction: 0,
      downloadedBytes: 1000,
      totalBytes: 1000,
      status: 'processing',
    })).toBe(0);
  });

  it('computes dynamic remaining seed seconds from seedTime and seededSeconds', () => {
    expect(resolveTorrentSeedRemainingSeconds(60, 60, 1500)).toBe(2100);
    expect(resolveTorrentSeedRemainingSeconds(12, undefined, 100)).toBe(720);
    expect(formatTorrentDuration(2100, 'en-US')).toBe('35 min 0 sec');
  });
});

describe('formatTorrentRatio', () => {
  it('formats positive torrent ratio with two decimal places', () => {
    expect(formatTorrentRatio(1500, 1000, 'en-US')).toBe('1.50');
    expect(formatTorrentRatio(2345, 1000, 'en-US')).toBe('2.35');
  });

  it('formats torrent ratio using the specified locale', () => {
    const formatted = formatTorrentRatio(1500, 1000, 'fa');
    expect(formatted).toBe(new Intl.NumberFormat('fa', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(1.5));
  });

  it('returns a dash when ratio cannot be calculated', () => {
    expect(formatTorrentRatio(0, 0, 'en-US')).toBe('—');
    expect(formatTorrentRatio(-10, 1000, 'en-US')).toBe('—');
    expect(formatTorrentRatio(1000, -10, 'en-US')).toBe('—');
    expect(formatTorrentRatio(1000, 0, 'en-US')).toBe('—');
    expect(formatTorrentRatio(Number.NaN, 1000, 'en-US')).toBe('—');
  });
});
