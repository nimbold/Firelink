const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

const decodeBase32ToHex = (input: string): string | undefined => {
  const normalized = input.trim().toLowerCase();
  if (normalized.length !== 32) return undefined;
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of normalized) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) return undefined;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  if (bytes.length !== 20) return undefined;
  return bytes.map(b => b.toString(16).padStart(2, '0')).join('');
};

export function extractMagnetInfoHash(rawUrl: string): string | undefined {
  try {
    const trimmed = rawUrl.trim();
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'magnet:'
      || parsed.username
      || parsed.password
      || parsed.host
      || parsed.port
      || parsed.pathname
      || parsed.hash
      || trimmed.includes('#')
    ) {
      return undefined;
    }
    let infoHash: string | undefined;
    for (const xt of parsed.searchParams.getAll('xt')) {
      const lower = xt.toLowerCase();
      if (lower.startsWith('urn:btmh:')) {
        if (!/^urn:btmh:1220[0-9a-f]{64}$/.test(lower)) return undefined;
        continue;
      }
      if (!lower.startsWith('urn:btih:')) return undefined;
      const rawHash = lower.slice(9).trim();
      const hash = /^[0-9a-f]{40}$/.test(rawHash) ? rawHash : decodeBase32ToHex(rawHash);
      if (!hash || (infoHash && infoHash !== hash)) return undefined;
      infoHash = hash;
    }
    return infoHash;
  } catch {
    return undefined;
  }
}

export function isValidMagnetUrl(rawUrl: string): boolean {
  return extractMagnetInfoHash(rawUrl) !== undefined;
}

export function extractValidDownloadUrls(text: string): string[] {
  const lines = text.split('\n');
  const urls: string[] = [];
  
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    
    // Split by whitespace in case multiple URLs are on one line
    const parts = trimmed.split(/\s+/);
    for (const part of parts) {
      try {
        const url = new URL(part);
        const isValidMagnet = url.protocol !== 'magnet:' || isValidMagnetUrl(part);
        const isValidNetworkHost = url.protocol === 'magnet:' || Boolean(url.hostname);
        if ((url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'ftp:' || url.protocol === 'sftp:' || url.protocol === 'magnet:') && isValidMagnet && isValidNetworkHost) {
          urls.push(url.toString());
        }
      } catch (e) {
        // Not a valid URL
      }
    }
  }
  
  return [...new Set(urls)];
}

/**
 * Validates newline-separated mirror URLs for normal (non-torrent, non-media)
 * downloads, returning a deduplicated newline-joined string or `undefined`.
 */
export function normalizeAndValidateMirrors(raw: string): string | undefined {
  const normalizedLines: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: URL;
    try {
      parsed = new URL(line);
    } catch {
      throw new Error('Enter valid mirror URLs.');
    }
    if (!parsed.hostname || !['http:', 'https:', 'ftp:', 'sftp:'].includes(parsed.protocol)) {
      throw new Error('Enter valid mirror URLs.');
    }
    if (!seen.has(line)) {
      seen.add(line);
      normalizedLines.push(line);
    }
  }
  return normalizedLines.length > 0 ? normalizedLines.join('\n') : undefined;
}
