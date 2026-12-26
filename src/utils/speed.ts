const SPEED_PATTERN = /^(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib|t|tb|tib)?(?:\/s)?$/i;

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
  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*([km])b?(?:\/s)?$/i);
  if (!match) return trimmed;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return '';
  const unit = match[2].toUpperCase() === 'M' ? 'MB/s' : 'KB/s';
  return `${value} ${unit}`;
}

export function hostMatchesProxyBypass(
  rawUrl: string | undefined | null,
  bypassRaw: string | undefined | null
): boolean {
  if (!rawUrl || !bypassRaw || !bypassRaw.trim()) return false;
  let host = '';
  try {
    host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  } catch {
    return false;
  }
  if (!host) return false;
  const rules = bypassRaw
    .split(/[,;\n\s]+/)
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean);
  for (const rule of rules) {
    if (rule === '*') return true;
    const pattern = rule.replace(/^\*\./, '').replace(/^\.+/, '');
    if (!pattern) continue;
    if (host === pattern || host.endsWith(`.${pattern}`)) {
      return true;
    }
  }
  return false;
}
