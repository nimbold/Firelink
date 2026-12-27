import { describe, expect, it } from 'vitest';
import {
  isInvalidMediaCookieBrowserProfileError,
  isMediaCookiePermissionDeniedError,
} from './downloadErrors';

describe('browser cookie profile errors', () => {
  it('recognizes the stable native error code', () => {
    expect(isInvalidMediaCookieBrowserProfileError(
      'MEDIA_COOKIE_PROFILE_INVALID: browser profile folder is missing or inaccessible'
    )).toBe(true);
  });

  it('does not classify unrelated or non-string errors', () => {
    expect(isInvalidMediaCookieBrowserProfileError('yt-dlp failed')).toBe(false);
    expect(isInvalidMediaCookieBrowserProfileError(undefined)).toBe(false);
  });

  it('recognizes native browser cookie permission-denied errors', () => {
    expect(isMediaCookiePermissionDeniedError(
      'MEDIA_COOKIE_PERMISSION_DENIED: Firelink does not have macOS permission to read Firefox cookies.'
    )).toBe(true);
    expect(isMediaCookiePermissionDeniedError(
      '  MEDIA_COOKIE_PERMISSION_DENIED: Firelink does not have permission to read Firefox cookies.'
    )).toBe(true);
    expect(isMediaCookiePermissionDeniedError('MEDIA_COOKIE_PROFILE_INVALID: missing')).toBe(false);
    expect(isMediaCookiePermissionDeniedError(undefined)).toBe(false);
  });
});
