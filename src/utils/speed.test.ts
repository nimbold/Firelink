import { describe, expect, it } from 'vitest';
import {
  formatBytesPerSec,
  formatSpeedLimitBadge,
  hostMatchesProxyBypass,
  parseSpeedLimitToKiB,
  parseSpeedToBytesPerSec
} from './speed';

describe('speed and proxy bypass helpers', () => {
  it('parses aria2 and yt-dlp speed strings into bytes per second', () => {
    expect(parseSpeedToBytesPerSec('0 B/s')).toBe(0);
    expect(parseSpeedToBytesPerSec('512 B/s')).toBe(512);
    expect(parseSpeedToBytesPerSec('100 KB/s')).toBe(102400);
    expect(parseSpeedToBytesPerSec('2.5 MB/s')).toBe(Math.round(2.5 * 1024 * 1024));
    expect(parseSpeedToBytesPerSec('~1.5 MiB/s')).toBe(Math.round(1.5 * 1024 * 1024));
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

  it('formats persisted speed limit badges and parses KiB consistently', () => {
    expect(formatSpeedLimitBadge('5M')).toBe('5 MB/s');
    expect(formatSpeedLimitBadge('512K')).toBe('512 KB/s');
    expect(formatSpeedLimitBadge('512')).toBe('512 KB/s');
    expect(formatSpeedLimitBadge('1G')).toBe('1 GB/s');
    expect(formatSpeedLimitBadge('2T')).toBe('2 TB/s');
    expect(formatSpeedLimitBadge('0')).toBe('');
    expect(formatSpeedLimitBadge('0B')).toBe('');
    expect(formatSpeedLimitBadge('')).toBe('');
    expect(parseSpeedLimitToKiB('2.5M')).toBe(2560);
    expect(parseSpeedLimitToKiB('2560K')).toBe(2560);
    expect(parseSpeedLimitToKiB('0.5M')).toBe(512);
    expect(parseSpeedLimitToKiB('0')).toBeNull();
    expect(parseSpeedLimitToKiB('0B')).toBeNull();
    expect(parseSpeedLimitToKiB('512B')).toBe(1);
    expect(parseSpeedLimitToKiB('1T')).toBe(1024 * 1024 * 1024);
    expect(parseSpeedLimitToKiB('')).toBeNull();
  });

  it('matches proxy bypass entries including subdomains, wildcards, IPv6, CIDR, <local>, and ports', () => {
    const bypass = 'localhost, 127.0.0.1, *.corp.internal, .local';
    expect(hostMatchesProxyBypass('http://localhost:8080/a.zip', bypass)).toBe(true);
    expect(hostMatchesProxyBypass('https://files.corp.internal/iso', bypass)).toBe(true);
    expect(hostMatchesProxyBypass('https://corp.internal/iso', bypass)).toBe(true);
    expect(hostMatchesProxyBypass('http://nas.local/movie.mkv', bypass)).toBe(true);
    expect(hostMatchesProxyBypass('https://notcorp.internal/iso', bypass)).toBe(false);
    expect(hostMatchesProxyBypass('https://example.com/a.zip', bypass)).toBe(false);
    expect(hostMatchesProxyBypass('https://example.com/a.zip', '*')).toBe(true);

    const extended = '[::1], 192.168.0.0/16, fd00::/8, <local>, files.example:8443';
    expect(hostMatchesProxyBypass('http://[::1]:8080/a.zip', extended)).toBe(true);
    expect(hostMatchesProxyBypass('http://192.168.10.5/a.zip', extended)).toBe(true);
    expect(hostMatchesProxyBypass('http://10.0.0.5/a.zip', extended)).toBe(false);
    expect(hostMatchesProxyBypass('http://[fd12::1]/a.zip', extended)).toBe(true);
    expect(hostMatchesProxyBypass('http://intranet/a.zip', extended)).toBe(true);
    expect(hostMatchesProxyBypass('https://files.example:8443/a.zip', extended)).toBe(true);
    expect(hostMatchesProxyBypass('https://files.example/a.zip', extended)).toBe(false);

    // Reject IPv4 suffix matching and malformed bracketed IPv6 port rules.
    expect(hostMatchesProxyBypass('http://10.192.168.1/a.zip', '192.168.1')).toBe(false);
    expect(hostMatchesProxyBypass('http://10.192.168.1/a.zip', '.192.168.1')).toBe(false);
    expect(hostMatchesProxyBypass('http://10.192.168.1/a.zip', '*.192.168.1')).toBe(false);
    expect(hostMatchesProxyBypass('http://[::1]:8080/a.zip', '[::1]:99999')).toBe(false);
    expect(hostMatchesProxyBypass('http://[::1]:8080/a.zip', '[::1]garbage')).toBe(false);
  });
});
