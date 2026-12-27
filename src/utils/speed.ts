const SPEED_PATTERN = /^~?\s*(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib|t|tb|tib)?(?:\/s)?$/i;

const UNIT_MULTIPLIERS: Record<string, number> = {
  '': 1,
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 * 1024,
  mb: 1024 * 1024,
  mib: 1024 * 1024,
  g: 1024 * 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  gib: 1024 * 1024 * 1024,
  t: 1024 * 1024 * 1024 * 1024,
  tb: 1024 * 1024 * 1024 * 1024,
  tib: 1024 * 1024 * 1024 * 1024,
};

export function parseSpeedToBytesPerSec(speed: string | undefined | null): number {
  if (!speed) return 0;
  const trimmed = speed.trim();
  if (!trimmed || trimmed === '-' || trimmed === '0' || trimmed === '0 B/s') return 0;
  const match = trimmed.match(SPEED_PATTERN);
  if (!match) return 0;
  const numeric = Number(match[1]);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  const unit = (match[2] || '').toLowerCase();
  const multiplier = UNIT_MULTIPLIERS[unit] ?? 1;
  return Math.round(numeric * multiplier);
}

export function formatBytesPerSec(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s';
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  const kib = bytesPerSec / 1024;
  if (kib < 1024) {
    return `${kib >= 100 ? Math.round(kib) : kib.toFixed(1)} KB/s`;
  }
  const mib = kib / 1024;
  if (mib < 1024) {
    return `${mib >= 100 ? Math.round(mib) : mib.toFixed(1)} MB/s`;
  }
  const gib = mib / 1024;
  return `${gib.toFixed(2)} GB/s`;
}

export function formatSpeedLimitBadge(limit: string | undefined | null): string {
  if (!limit) return '';
  const trimmed = limit.trim();
  if (!trimmed) return '';
  if (/^0+(?:\.0+)?\s*(?:[kmgt]i?)?b?(?:\/s)?$/i.test(trimmed)) return '';
  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?(?:\/s)?$/i);
  if (!match) return trimmed;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return '';
  const suffix = (match[2] || 'K').toUpperCase();
  const unit = suffix === 'T'
    ? 'TB/s'
    : suffix === 'G'
      ? 'GB/s'
      : suffix === 'M'
        ? 'MB/s'
        : 'KB/s';
  return `${value} ${unit}`;
}

export function parseSpeedLimitToKiB(limit: string | undefined | null): number | null {
  if (!limit) return null;
  const trimmed = limit.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(?:([kmgt])i?b?|b)?(?:\/s)?$/i);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const rawSuffix = match[2]?.toUpperCase() || '';
  if (!rawSuffix && /b(?:\/s)?$/i.test(trimmed)) {
    return Math.max(1, Math.round(value / 1024));
  }
  const suffix = rawSuffix || 'K';
  if (suffix === 'T') return Math.round(value * 1024 * 1024 * 1024);
  if (suffix === 'G') return Math.round(value * 1024 * 1024);
  if (suffix === 'M') return Math.round(value * 1024);
  return Math.round(value);
}

const parseIpv4ToInt = (ip: string): number | null => {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
};

const parseIpv6ToBigInt = (ip: string): bigint | null => {
  const clean = ip.replace(/^\[|\]$/g, '');
  if (!clean.includes(':')) return null;
  const doubleColonParts = clean.split('::');
  if (doubleColonParts.length > 2) return null;
  const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
  const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (doubleColonParts.length === 1 && missing !== 0) return null;
  if (doubleColonParts.length === 2 && missing < 1) return null;
  const groups = [
    ...left,
    ...Array(Math.max(0, missing)).fill('0'),
    ...right,
  ];
  if (groups.length !== 8) return null;
  let out = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    out = (out << 16n) | BigInt(parseInt(group, 16));
  }
  return out;
};

const ipMatchesCidr = (host: string, cidr: string): boolean => {
  const slash = cidr.indexOf('/');
  if (slash <= 0) return false;
  const netStr = cidr.slice(0, slash).trim().replace(/^\[|\]$/g, '');
  const prefix = Number(cidr.slice(slash + 1).trim());
  if (!Number.isInteger(prefix) || prefix < 0) return false;

  const hostV4 = parseIpv4ToInt(host);
  const netV4 = parseIpv4ToInt(netStr);
  if (hostV4 !== null && netV4 !== null && prefix <= 32) {
    const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
    return ((hostV4 & mask) >>> 0) === ((netV4 & mask) >>> 0);
  }

  const hostV6 = parseIpv6ToBigInt(host);
  const netV6 = parseIpv6ToBigInt(netStr);
  if (hostV6 !== null && netV6 !== null && prefix <= 128) {
    const shift = BigInt(128 - prefix);
    const mask = prefix === 0 ? 0n : (((1n << 128n) - 1n) >> shift) << shift;
    return (hostV6 & mask) === (netV6 & mask);
  }
  return false;
};

const splitBypassRuleHostAndPort = (rule: string): { host: string; port: number | null } | null => {
  if (rule.startsWith('[')) {
    const closeIdx = rule.indexOf(']');
    if (closeIdx <= 1) return null;
    const ip = rule.slice(1, closeIdx);
    const tail = rule.slice(closeIdx + 1);
    if (!tail) {
      return { host: ip, port: null };
    }
    if (tail.startsWith(':')) {
      const portStr = tail.slice(1);
      if (/^\d+$/.test(portStr)) {
        const port = Number(portStr);
        if (Number.isInteger(port) && port > 0 && port <= 65535) {
          return { host: ip, port };
        }
      }
    }
    return null;
  }
  const firstColon = rule.indexOf(':');
  if (firstColon > 0 && rule.indexOf(':', firstColon + 1) === -1) {
    const portStr = rule.slice(firstColon + 1);
    if (!/^\d+$/.test(portStr)) return null;
    const port = Number(portStr);
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return { host: rule.slice(0, firstColon), port };
    }
    return null;
  }
  return { host: rule, port: null };
};

const defaultPortForProtocol = (protocol: string): number | null => {
  if (protocol === 'http:') return 80;
  if (protocol === 'https:') return 443;
  if (protocol === 'ftp:') return 21;
  if (protocol === 'sftp:') return 22;
  return null;
};

export function hostMatchesProxyBypass(
  rawUrl: string | undefined | null,
  bypassRaw: string | undefined | null
): boolean {
  if (!rawUrl || !bypassRaw || !bypassRaw.trim()) return false;
  let host = '';
  let urlPort: number | null = null;
  try {
    const parsed = new URL(rawUrl);
    host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    urlPort = parsed.port ? Number(parsed.port) : defaultPortForProtocol(parsed.protocol);
  } catch {
    return false;
  }
  if (!host) return false;
  const isIpHost = parseIpv4ToInt(host) !== null || parseIpv6ToBigInt(host) !== null;
  const hostV6 = parseIpv6ToBigInt(host);
  const rules = bypassRaw
    .split(/[,;\r\n\t\s]+/)
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean);
  for (const rule of rules) {
    if (rule === '*') return true;
    if (rule === '<local>') {
      if (!isIpHost && !host.includes('.')) return true;
      continue;
    }
    if (rule.includes('/')) {
      if (isIpHost && ipMatchesCidr(host, rule)) return true;
      continue;
    }
    const split = splitBypassRuleHostAndPort(rule);
    if (!split) continue;
    const { host: ruleHost, port: rulePort } = split;
    if (rulePort !== null && urlPort !== rulePort) continue;
    const isWildcardOrLeadingDot = ruleHost.startsWith('*.') || ruleHost.startsWith('.');
    const pattern = ruleHost
      .replace(/^\[|\]$/g, '')
      .replace(/^\*\./, '')
      .replace(/^\.+/, '')
      .replace(/\.+$/, '');
    if (!pattern) continue;
    if (hostV6 !== null) {
      const patternV6 = parseIpv6ToBigInt(pattern);
      if (patternV6 !== null && hostV6 === patternV6) return true;
      continue;
    }
    if (isIpHost) {
      if (!isWildcardOrLeadingDot && host === pattern) return true;
      continue;
    }
    if (host === pattern || host.endsWith(`.${pattern}`)) {
      return true;
    }
  }
  return false;
}
