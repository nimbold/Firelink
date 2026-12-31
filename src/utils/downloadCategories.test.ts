import { describe, expect, it } from 'vitest';
import {
  applyCategoryExtensions,
  classifyFileCategory,
  createDefaultDownloadCategories,
  findExtensionConflicts,
  isBuiltInCategoryModified,
  isExplicitDestinationPath,
  normalizeExtensionToken,
  parseExtensionTokens,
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
});
