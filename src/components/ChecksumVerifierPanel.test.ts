import { describe, expect, it } from 'vitest';
import { parseInitialChecksum } from './ChecksumVerifierPanel';

describe('ChecksumVerifierPanel digest parser', () => {
  const sha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const sha1 = 'da39a3ee5e6b4b0d3255bfef95601890afd80709';
  const md5 = 'd41d8cd98f00b204e9800998ecf8427e';

  it('parses ALGO=hex, BSD, ALGO:hex, and sha256sum formats cleanly', () => {
    expect(parseInitialChecksum(`sha-256=${sha256}`)).toEqual({ algorithm: 'SHA-256', digest: sha256 });
    expect(parseInitialChecksum(`SHA256 (release.iso) = ${sha256}`)).toEqual({ algorithm: 'SHA-256', digest: sha256 });
    expect(parseInitialChecksum(`sha1:${sha1}`)).toEqual({ algorithm: 'SHA-1', digest: sha1 });
    expect(parseInitialChecksum(`${sha256}  archive=v1.iso`)).toEqual({ algorithm: 'SHA-256', digest: sha256 });
    expect(parseInitialChecksum(`${md5} *sample.bin`)).toEqual({ algorithm: 'MD5', digest: md5 });
    expect(parseInitialChecksum(sha1)).toEqual({ algorithm: 'SHA-1', digest: sha1 });
  });
});
