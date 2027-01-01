import { describe, expect, it } from 'vitest';
import {
  applyCategoryExtensions,
  classifyFileCategory,
  createDefaultDownloadCategories,
  findExtensionConflicts,
  isBuiltInCategoryModified,
  isExplicitDestinationPath,
  normalizeCategoryName,
  normalizeExtensionToken,
  normalizeRelativeCategorySubfolder,
  parseExtensionTokens,
  resolveEffectiveCategoryId,
  restoreOrphanedBuiltInExtensions,
  sanitizeCategorySubfolderSuggestion,
  sanitizeDownloadCategories,
} from './downloadCategories';

describe('downloadCategories', () => {
  it('normalizes valid extensions and rejects unsafe tokens', () => {
    expect(normalizeExtensionToken('.EPUB')).toBe('epub');
    expect(normalizeExtensionToken('  ..tar.gz  ')).toBe('tar.gz');
    expect(normalizeExtensionToken('z')).toBe('z');
    expect(normalizeExtensionToken('c++')).toBe('c++');
    expect(normalizeExtensionToken('woff2')).toBe('woff2');

    expect(normalizeExtensionToken('')).toBeNull();
    expect(normalizeExtensionToken('...')).toBeNull();
    expect(normalizeExtensionToken('a..b')).toBeNull();
    expect(normalizeExtensionToken('../etc')).toBeNull();
    expect(normalizeExtensionToken('a/b')).toBeNull();
    expect(normalizeExtensionToken('my ext')).toBeNull();
    expect(normalizeExtensionToken('trailing.')).toBeNull();
  });

  it('parses comma, space, and semicolon separated extension input', () => {
    const parsed = parseExtensionTokens('.epub, mobi; .AZW3  bad/ext  epub');
    expect(parsed.valid).toEqual(['epub', 'mobi', 'azw3']);
    expect(parsed.invalid).toEqual(['bad/ext']);
  });

  it('detects conflicts against built-in categories and reassigns atomically', () => {
    const defaults = createDefaultDownloadCategories();
    const conflicts = findExtensionConflicts(['epub', 'mobi', 'svg', 'rs'], null, defaults);
    expect(conflicts.map(c => [c.extension, c.ownerId])).toEqual([
      ['epub', 'Documents'],
      ['mobi', 'Documents'],
      ['svg', 'Pictures'],
    ]);

    const withCustom = [
      ...defaults.filter(r => r.id !== 'Other'),
      {
        id: 'custom:ebooks',
        name: 'Ebooks',
        isBuiltIn: false,
        extensions: [],
        subfolder: 'Ebooks',
        icon: 'book-open',
        color: 'emerald',
      },
      defaults.find(r => r.id === 'Other')!,
    ];

    const updated = applyCategoryExtensions(withCustom, 'custom:ebooks', ['epub', 'mobi', 'azw3']);
    const docs = updated.find(r => r.id === 'Documents')!;
    const ebooks = updated.find(r => r.id === 'custom:ebooks')!;
    expect(ebooks.extensions).toEqual(['epub', 'mobi', 'azw3']);
    expect(docs.extensions).not.toContain('epub');
    expect(docs.extensions).not.toContain('mobi');
    expect(docs.extensions).not.toContain('azw3');
    expect(docs.extensions).toContain('pdf');
    expect(isBuiltInCategoryModified(docs)).toBe(true);
  });

  it('classifies files across built-ins, custom rules, compound extensions, and torrents', () => {
    const base = createDefaultDownloadCategories();
    const withCustom = applyCategoryExtensions(
      [
        ...base.filter(r => r.id !== 'Other'),
        {
          id: 'custom:ebooks',
          name: 'Ebooks',
          isBuiltIn: false,
          extensions: [],
          subfolder: 'Ebooks',
          icon: 'book-open',
          color: 'emerald',
        },
        {
          id: 'custom:tarballs',
          name: 'Tarballs',
          isBuiltIn: false,
          extensions: ['tar.gz'],
          subfolder: 'Tarballs',
          icon: 'archive',
          color: 'amber',
        },
        base.find(r => r.id === 'Other')!,
      ],
      'custom:ebooks',
      ['epub', 'mobi', 'azw3']
    );

    expect(classifyFileCategory('book.EPUB', false, withCustom)).toBe('custom:ebooks');
    expect(classifyFileCategory('release.tar.gz', false, withCustom)).toBe('custom:tarballs');
    expect(classifyFileCategory('single.gz', false, withCustom)).toBe('Compressed');
    expect(classifyFileCategory('book.epub', true, withCustom)).toBe('Torrents');
    expect(classifyFileCategory('README', false, withCustom)).toBe('Other');
    expect(classifyFileCategory('.gitignore', false, withCustom)).toBe('Other');
  });

  it('sanitizes persisted rules, keeps Other last, and migrates legacy subfolder overrides', () => {
    const migrated = sanitizeDownloadCategories(
      undefined,
      { Movies: 'Cinema', Documents: '' },
      { Documents: '/Volumes/Docs' }
    );
    expect(migrated).toHaveLength(8);
    expect(migrated[migrated.length - 1].id).toBe('Other');
    expect(migrated.find(r => r.id === 'Movies')?.subfolder).toBe('Cinema');
    expect(migrated.find(r => r.id === 'Documents')?.directoryOverride).toBe('/Volumes/Docs');
  });

  it('guards reserved Windows folder names, empty punctuation suggestions, and explicit path detection', () => {
    expect(sanitizeCategorySubfolderSuggestion('???')).toBe('Custom');
    expect(sanitizeCategorySubfolderSuggestion('CON')).toBe('category-CON');
    expect(sanitizeCategorySubfolderSuggestion('nul.txt')).toBe('category-nul.txt');
    expect(isExplicitDestinationPath('/Volumes/Books')).toBe(true);
    expect(isExplicitDestinationPath('~/Books')).toBe(true);
    expect(isExplicitDestinationPath('D:\\Books')).toBe(true);
    expect(isExplicitDestinationPath('Books/Ebooks')).toBe(false);
  });

  it('does not falsely flag built-ins as modified when custom categories claim their extensions, and restores them on delete', () => {
    const defaults = createDefaultDownloadCategories();
    const withEbooks = applyCategoryExtensions(
      [
        ...defaults.filter(r => r.id !== 'Other'),
        {
          id: 'custom:ebooks',
          name: 'Ebooks',
          isBuiltIn: false,
          extensions: [],
          subfolder: 'Ebooks',
          icon: 'book-open',
          color: 'emerald',
        },
        defaults.find(r => r.id === 'Other')!,
      ],
      'custom:ebooks',
      ['epub', 'mobi', 'azw3']
    );
    const docs = withEbooks.find(r => r.id === 'Documents')!;
    expect(isBuiltInCategoryModified(docs, withEbooks)).toBe(false);

    const remaining = withEbooks.filter(r => r.id !== 'custom:ebooks');
    const restored = restoreOrphanedBuiltInExtensions(['epub', 'mobi', 'azw3', 'customonly'], remaining);
    const restoredDocs = restored.find(r => r.id === 'Documents')!;
    expect(restoredDocs.extensions).toContain('epub');
    expect(restoredDocs.extensions).toContain('mobi');
    expect(restoredDocs.extensions).toContain('azw3');
    expect(restoredDocs.extensions).not.toContain('customonly');
  });

  it('respects reassigned .torrent extension for filename classification while keeping isTorrent transfers in Torrents', () => {
    const defaults = createDefaultDownloadCategories();
    const reassigned = applyCategoryExtensions(
      [
        ...defaults.filter(r => r.id !== 'Other'),
        {
          id: 'custom:linux',
          name: 'Linux',
          isBuiltIn: false,
          extensions: [],
          subfolder: 'Linux',
          icon: 'terminal',
          color: 'sky',
        },
        defaults.find(r => r.id === 'Other')!,
      ],
      'custom:linux',
      ['torrent']
    );
    expect(classifyFileCategory('ubuntu.torrent', false, reassigned)).toBe('custom:linux');
    expect(classifyFileCategory('ubuntu.torrent', true, reassigned)).toBe('Torrents');
  });

  it('hardens custom IDs, Unicode names, 3-part extensions, subfolders, and orphaned category fallback', () => {
    expect(normalizeExtensionToken('\u212A')).toBeNull(); // Kelvin sign U+212A
    expect(normalizeExtensionToken('pkg.tar.zst')).toBe('pkg.tar.zst');
    expect(normalizeExtensionToken('tar.gz.asc')).toBe('tar.gz.asc');
    expect(normalizeExtensionToken('a.b.c.d')).toBeNull();

    // Unicode code-point truncation must never split a surrogate pair or retain control chars.
    const emojiName = normalizeCategoryName(`${'a'.repeat(47)}📚\u0085\u0007`);
    expect(Array.from(emojiName)).toHaveLength(48);
    expect(emojiName.endsWith('📚')).toBe(true);
    expect(emojiName.includes('\u0085')).toBe(false);
    expect(emojiName.includes('\u0007')).toBe(false);

    // Windows reserved names are prefixed safely, while drive-relative paths, NTFS ADS,
    // traversal segments, and trailing dots are stripped/normalized (matching Rust).
    expect(sanitizeCategorySubfolderSuggestion('CON .txt')).toBe('category-CON .txt');
    expect(sanitizeCategorySubfolderSuggestion('COM¹')).toBe('category-COM¹');
    expect(normalizeRelativeCategorySubfolder('C:Evil/Books:stream/CON .txt/Notes./Sub', 'Fallback'))
      .toBe('category-CON .txt/Notes/Sub');
    expect(normalizeRelativeCategorySubfolder('C:Evil/Books:stream/COM¹', 'Fallback'))
      .toBe('category-COM¹');
    expect(normalizeRelativeCategorySubfolder('C:Evil/Books:stream/..', 'Fallback'))
      .toBe('Fallback');

    const duplicatedExtensions = [
      ...Array.from({ length: 70 }, () => 'epub'),
      'mobi',
    ];
    const sanitized = sanitizeDownloadCategories([
      { id: 'toString', name: 'Proto', isBuiltIn: false, extensions: ['foo'], subfolder: 'Proto', icon: 'folder', color: 'sky' },
      { id: 'constructor', name: 'Ctor', isBuiltIn: false, extensions: ['bar'], subfolder: 'Ctor', icon: 'folder', color: 'sky' },
      { id: 'all', name: 'Reserved', isBuiltIn: false, extensions: ['baz'], subfolder: 'Reserved', icon: 'folder', color: 'sky' },
      { id: 'queue:main', name: 'QueueCollision', isBuiltIn: false, extensions: ['qux'], subfolder: 'Queue', icon: 'folder', color: 'sky' },
      // Empty-name entry must not poison seenIds for a subsequent valid entry with the same ID.
      { id: 'custom:books', name: '   ', isBuiltIn: false, extensions: ['bad'], subfolder: 'Bad', icon: 'folder', color: 'sky' },
      { id: 'custom:books', name: 'Books', isBuiltIn: false, extensions: duplicatedExtensions, subfolder: 'Books', icon: 'book-open', color: 'emerald' },
      { id: 'custom:pkgs', name: 'Packages', isBuiltIn: false, extensions: ['pkg.tar.zst'], subfolder: 'Packages', icon: 'archive', color: 'amber' },
    ]);

    expect(sanitized.some(rule => rule.id === 'toString')).toBe(false);
    expect(sanitized.some(rule => rule.id === 'constructor')).toBe(false);
    expect(sanitized.some(rule => rule.id === 'all')).toBe(false);
    expect(sanitized.some(rule => rule.id === 'queue:main')).toBe(false);

    const books = sanitized.find(rule => rule.id === 'custom:books');
    expect(books?.extensions).toEqual(['epub', 'mobi']);
    expect(classifyFileCategory('firefox.pkg.tar.zst', false, sanitized)).toBe('custom:pkgs');
    expect(resolveEffectiveCategoryId('custom:books', sanitized)).toBe('custom:books');
    expect(resolveEffectiveCategoryId('custom:deleted-id', sanitized)).toBe('Other');
    expect(resolveEffectiveCategoryId('toString', sanitized)).toBe('Other');
  });
});
