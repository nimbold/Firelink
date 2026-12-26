import { describe, expect, it } from 'vitest';
import {
  formatBytesPerSec,
  formatSpeedLimitBadge,
  hostMatchesProxyBypass,
  parseSpeedToBytesPerSec
} from './speed';

describe('speed and proxy bypass helpers', () => {
  it('parses aria2 and yt-dlp speed strings into bytes per second', () => {
    expect(parseSpeedToBytesPerSec('0 B/s')).toBe(0);
    expect(parseSpeedToBytesPerSec('512 B/s')).toBe(512);
    expect(parseSpeedToBytesPerSec('100 KB/s')).toBe(102400);
    expect(parseSpeedToBytesPerSec('2.5 MB/s')).toBe(Math.round(2.5 * 1024 * 1024));
    expect(parseSpeedToBytesPerSec('1.25 GiB/s')).toBe(Math.round(1.25 * 1024 * 1024 * 1024));
    expect(parseSpeedToBytesPerSec('invalid')).toBe(0);
  });

  it('formats aggregate throughput cleanly', () => {
    expect(formatBytesPerSec(0)).toBe('0 B/s');
    expect(formatBytesPerSec(750)).toBe('750 B/s');
    expect(formatBytesPerSec(256 * 1024)).toBe('256 KB/s');
    expect(formatBytesPerSec(14.25 * 1024 * 1024)).toBe('14.3 MB/s');
    expect(formatBytesPerSec(1.5 * 1024 * 1024 * 1024)).toBe('1.50 GB/s');
  });

  it('formats persisted speed limit badges', () => {
    expect(formatSpeedLimitBadge('5M')).toBe('5 MB/s');
    expect(formatSpeedLimitBadge('512K')).toBe('512 KB/s');
    expect(formatSpeedLimitBadge('')).toBe('');
  });

  it('matches proxy bypass entries including subdomains and wildcards', () => {
    const bypass = 'localhost, 127.0.0.1, *.corp.internal, .local';
    expect(hostMatchesProxyBypass('http://localhost:8080/a.zip', bypass)).toBe(true);
    expect(hostMatchesProxyBypass('https://files.corp.internal/iso', bypass)).toBe(true);
    expect(hostMatchesProxyBypass('https://corp.internal/iso', bypass)).toBe(true);
    expect(hostMatchesProxyBypass('http://nas.local/movie.mkv', bypass)).toBe(true);
    expect(hostMatchesProxyBypass('https://notcorp.internal/iso', bypass)).toBe(false);
    expect(hostMatchesProxyBypass('https://example.com/a.zip', bypass)).toBe(false);
    expect(hostMatchesProxyBypass('https://example.com/a.zip', '*')).toBe(true);
  });
});
