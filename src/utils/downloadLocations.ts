import { join, homeDir } from '@tauri-apps/api/path';
import type { DownloadCategory } from '../bindings/DownloadCategory';
import type { DownloadCategoryRule } from '../bindings/DownloadCategoryRule';
import {
  BUILT_IN_CATEGORY_IDS,
  createDefaultDownloadCategories,
  normalizeRelativeCategorySubfolder,
  projectCategoryMaps,
  sanitizeDownloadCategories,
} from './downloadCategories';
import { MAX_DOWNLOAD_FILENAME_BYTES, truncateUtf8ToBytes } from './downloads';

export const expandTilde = async (path: string): Promise<string> => {
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    const home = await homeDir();
    return join(home, path.slice(2));
  }
  if (path === '~') {
    return homeDir();
  }
  return path;
};

export const DOWNLOAD_CATEGORIES: DownloadCategory[] = [...BUILT_IN_CATEGORY_IDS];

export const DEFAULT_CATEGORY_SUBFOLDERS: Record<string, string> = {
  Musics: 'Musics',
  Movies: 'Movies',
  Compressed: 'Compressed',
  Documents: 'Documents',
  Pictures: 'Pictures',
  Applications: 'Applications',
  Torrents: 'Torrents',
  Other: 'Other'
};

export interface DownloadLocationSettings {
  baseDownloadFolder: string;
  categorySubfoldersEnabled: boolean;
  categorySubfolders: Record<string, string>;
  categoryDirectoryOverrides: Record<string, string>;
  downloadCategories?: DownloadCategoryRule[];
}

interface LegacyDownloadLocationSettings {
  baseDownloadFolder?: unknown;
  categorySubfoldersEnabled?: unknown;
  categorySubfolders?: unknown;
  categoryDirectoryOverrides?: unknown;
  downloadCategories?: unknown;
  defaultDownloadPath?: unknown;
  downloadDirectories?: unknown;
}

export interface AddWindowLocationSuggestion {
  path: string;
  isManual: boolean;
}

const MAX_BATCH_FOLDER_NAME_LENGTH = 96;
const WEAK_BATCH_PAGE_TITLES = new Set(['new tab', 'untitled', 'about:blank']);

const truncateBatchFolderName = (value: string): string => Array.from(value)
  .filter(character => {
    const codePoint = character.codePointAt(0) || 0;
    return codePoint < 0xd800 || codePoint > 0xdfff;
  })
  .slice(0, MAX_BATCH_FOLDER_NAME_LENGTH)
  .join('');

export const sanitizeBatchFolderName = (value: string): string => {
  const name = truncateBatchFolderName(
    value
      .trim()
      .replace(/[\u0000-\u001f\u007f]/g, '-')
      .replace(/[<>:"/\\|?*]/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/-+/g, '-')
      .replace(/^[ .-]+|[ .-]+$/g, '')
  );
  // Preserve room for the reserved Windows device-name prefix when needed.
  let sanitized = truncateUtf8ToBytes(name, MAX_DOWNLOAD_FILENAME_BYTES)
    .trim()
    .replace(/[ .-]+$/g, '');

  if (!sanitized || sanitized === '.' || sanitized === '..') return '';
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i.test(sanitized)) {
    sanitized = truncateUtf8ToBytes(
      truncateBatchFolderName(`batch-${sanitized}`), MAX_DOWNLOAD_FILENAME_BYTES
    ).replace(/[ .-]+$/g, '');
  }
  return sanitized;
};

const batchFolderSlugFromReferer = (referer: string): string => {
  try {
    const url = new URL(referer);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return '';
    const path = url.pathname.replace(/^\/+|\/+$/g, '');
    return sanitizeBatchFolderName(`${url.hostname}${path ? `-${path}` : ''}`);
  } catch {
    return '';
  }
};

const batchFolderNameFromFiles = (fileNames: string[]): string => {
  const stems = fileNames
    .map(fileName => fileName.replace(/\\/g, '/').split('/').pop() || '')
    .map(fileName => fileName.replace(/\.[^.]+$/, ''))
    .filter(Boolean);
  if (stems.length === 0) return '';

  const partStems = stems.map(stem => stem.replace(/[._ -]?part\s*\d+$/i, ''));
  const candidate = partStems.every(stem => stem && stem === partStems[0])
    ? partStems[0]
    : stems.length === 1 ? stems[0] : '';
  return candidate ? sanitizeBatchFolderName(candidate) : '';
};

export const deriveBatchFolderName = (
  pageTitle?: string | null,
  referer?: string | null,
  now = new Date(),
  fileNames: string[] = []
): string => {
  const title = pageTitle?.trim() || '';
  if (title && !WEAK_BATCH_PAGE_TITLES.has(title.toLowerCase())) {
    const safeTitle = sanitizeBatchFolderName(title);
    if (safeTitle) return safeTitle;
  }

  const fileNameSlug = batchFolderNameFromFiles(fileNames);
  if (fileNameSlug) return fileNameSlug;

  const refererSlug = batchFolderSlugFromReferer(referer?.trim() || '');
  if (refererSlug) return refererSlug;

  const timestamp = now.toISOString().replace(/[.:]/g, '-').replace('T', '-').replace('Z', '');
  return `firelink-batch-${timestamp}`;
};

export const resolveSubfolderDestination = async (
  destination: string,
  folderName: string
): Promise<string> => {
  const root = await expandTilde(destination.trim() || '~/Downloads');
  const safeFolderName = sanitizeBatchFolderName(folderName);
  return safeFolderName ? join(root, safeFolderName) : root;
};

export const resolveInitialAddWindowLocation = (
  baseDownloadFolder: string,
  rememberLastUsedDownloadDirectory: boolean,
  lastUsedDownloadDirectory: string | null
): AddWindowLocationSuggestion => {
  const rememberedPath = rememberLastUsedDownloadDirectory
    ? lastUsedDownloadDirectory?.trim()
    : undefined;
  const basePath = baseDownloadFolder.trim() || '~/Downloads';
  return {
    path: rememberedPath || basePath,
    isManual: Boolean(rememberedPath)
  };
};

export interface AddWindowFolderPromptOptions {
  title: string;
}

export interface AddWindowFolderPickerOptions extends AddWindowFolderPromptOptions {
  defaultPath: string;
}

export type AddWindowFolderPromptResult =
  | { status: 'selected'; path: string }
  | { status: 'cancelled' }
  | { status: 'stale' };

export const resolveAddWindowPromptOptions = (
  items: Array<{ file: string; selected?: boolean }>
): AddWindowFolderPromptOptions => {
  const activeItems = items.filter(item => item.selected !== false);
  const firstActiveItem = activeItems[0] ?? items[0];
  const fileStem = firstActiveItem?.file?.trim();
  const title = activeItems.length === 1 && fileStem
    ? `Choose a folder for ${fileStem}`
    : 'Choose download folder';
  return { title };
};

export const resolveAddWindowPromptRoot = async ({
  items,
  saveLocation,
  isSaveLocationManual,
  resolveCategoryPath
}: {
  items: Array<{ file: string; selected?: boolean; isTorrent?: boolean }>;
  saveLocation: string;
  isSaveLocationManual: boolean;
  resolveCategoryPath: (fileName: string, isTorrent?: boolean) => Promise<string>;
}): Promise<string> => {
  if (isSaveLocationManual) return saveLocation;
  const activeItems = items.filter(item => item.selected !== false);
  const firstActiveItem = activeItems[0] ?? items[0];
  if (activeItems.length === 1 && firstActiveItem?.file?.trim()) {
    return resolveCategoryPath(firstActiveItem.file.trim(), firstActiveItem.isTorrent === true);
  }
  return saveLocation;
};

export const normalizeFolderPickerSelection = (selection: unknown): string | null => {
  const candidates = Array.isArray(selection) ? selection : [selection];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      // Whitespace is useful to distinguish a blank result from a real path,
      // but it is also legal in directory names and must not be removed.
      return candidate;
    }
  }
  return null;
};

export const runAddWindowFolderPrompt = async ({
  items,
  saveLocation,
  isSaveLocationManual,
  isCurrentRequest,
  resolveCategoryPath,
  expandPath,
  openFolder
}: {
  items: Array<{ file: string; selected?: boolean; isTorrent?: boolean }>;
  saveLocation: string;
  isSaveLocationManual: boolean;
  isCurrentRequest: () => boolean;
  resolveCategoryPath: (fileName: string, isTorrent?: boolean) => Promise<string>;
  expandPath: (path: string) => Promise<string>;
  openFolder: (options: AddWindowFolderPickerOptions) => Promise<unknown>;
}): Promise<AddWindowFolderPromptResult> => {
  if (!isCurrentRequest()) return { status: 'stale' };

  const suggestedLocation = await resolveAddWindowPromptRoot({
    items,
    saveLocation,
    isSaveLocationManual,
    resolveCategoryPath
  });
  if (!isCurrentRequest()) return { status: 'stale' };

  const defaultPath = await expandPath(suggestedLocation);
  if (!isCurrentRequest()) return { status: 'stale' };

  const selection = await openFolder({
    ...resolveAddWindowPromptOptions(items),
    defaultPath
  });
  if (!isCurrentRequest()) return { status: 'stale' };

  const path = normalizeFolderPickerSelection(selection);
  return path ? { status: 'selected', path } : { status: 'cancelled' };
};

const stringRecord = (value: unknown): Record<string, string> => {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      .map(([key, path]) => [key, path.trim()])
  );
};

const hasOwn = (value: Record<string, string>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

const normalizedForComparison = (value: string): string =>
  value.replace(/\\/g, '/').replace(/\/+$/, '');

const legacyDerivedPath = (base: string, subfolder: string): string =>
  [normalizedForComparison(base), subfolder.replace(/^[\\/]+|[\\/]+$/g, '')]
    .filter(Boolean)
    .join('/');

const isWindowsLikePath = (value: string): boolean =>
  /^[a-z]:[\\/]/i.test(value) || value.startsWith('\\\\') || value.includes('\\');

const trimNonRootTrailingSeparators = (value: string): string => {
  if (/^[a-zA-Z]:[\\/]+$/.test(value)) {
    return `${value.slice(0, 2)}\\`;
  }
  if (/^\/+$/.test(value)) {
    return '/';
  }
  return value.replace(/[\\/]+$/, '');
};

export const formatDerivedCategoryPath = (base: string, subfolder: string): string => {
  const trimmedBase = base.trim() || '~/Downloads';
  const normalizedBase = trimNonRootTrailingSeparators(trimmedBase);
  const relative = subfolder.replace(/^[\\/]+|[\\/]+$/g, '');
  if (!relative) return normalizedBase;
  const separator = isWindowsLikePath(trimmedBase) ? '\\' : '/';
  const normalizedRelative = relative.replace(/[\\/]+/g, separator);
  if (normalizedBase.endsWith('/') || normalizedBase.endsWith('\\')) {
    return `${normalizedBase}${normalizedRelative}`;
  }
  return `${normalizedBase}${separator}${normalizedRelative}`;
};

export const subfolderFromDerivedCategoryPath = (
  value: string,
  base: string
): string | null => {
  const normalizedValue = normalizedForComparison(value.trim());
  const normalizedBase = normalizedForComparison((base.trim() || '~/Downloads'));
  const isWindows = isWindowsLikePath(base);
  const comparableValue = isWindows ? normalizedValue.toLowerCase() : normalizedValue;
  const comparableBase = isWindows ? normalizedBase.toLowerCase() : normalizedBase;

  if (comparableValue === comparableBase) return '';
  if (!comparableValue.startsWith(`${comparableBase}/`)) return null;
  return normalizedValue.slice(normalizedBase.length + 1);
};

export const normalizeCategorySubfolder = (
  value: string,
  fallback: string
): string => normalizeRelativeCategorySubfolder(value, fallback);

export const normalizeDownloadLocationSettings = (
  value: LegacyDownloadLocationSettings
): DownloadLocationSettings => {
  const baseDownloadFolder =
    (typeof value.baseDownloadFolder === 'string' && value.baseDownloadFolder.trim()) ||
    (typeof value.defaultDownloadPath === 'string' && value.defaultDownloadPath.trim()) ||
    '~/Downloads';
  const categorySubfoldersEnabled = value.categorySubfoldersEnabled !== false;
  const persistedSubfolders = stringRecord(value.categorySubfolders);
  const categorySubfolders = Object.fromEntries(
    DOWNLOAD_CATEGORIES.map(category => {
      const persistedValue = hasOwn(persistedSubfolders, category)
        ? persistedSubfolders[category]
        : DEFAULT_CATEGORY_SUBFOLDERS[category];
      return [
        category,
        normalizeCategorySubfolder(persistedValue, DEFAULT_CATEGORY_SUBFOLDERS[category])
      ];
    })
  );
  const categoryDirectoryOverrides = stringRecord(value.categoryDirectoryOverrides);
  const legacyDirectories = stringRecord(value.downloadDirectories);
  const legacyAliases: Record<string, string> = {
    Musics: 'Audio',
    Movies: 'Video',
    Compressed: 'Archives',
    Documents: 'Documents',
    Pictures: 'Images',
    Applications: 'Apps',
    Torrents: 'Torrents',
    Other: 'Other'
  };

  for (const category of DOWNLOAD_CATEGORIES) {
    const legacyDirectory =
      legacyDirectories[category] || legacyDirectories[legacyAliases[category]];
    if (categoryDirectoryOverrides[category] || !legacyDirectory) continue;
    const expected = legacyDerivedPath(baseDownloadFolder, categorySubfolders[category]);
    if (normalizedForComparison(legacyDirectory) !== expected) {
      categoryDirectoryOverrides[category] = legacyDirectory;
    }
  }

  const downloadCategories = sanitizeDownloadCategories(
    value.downloadCategories,
    categorySubfolders,
    categoryDirectoryOverrides
  );
  const projected = projectCategoryMaps(downloadCategories);

  return {
    baseDownloadFolder,
    categorySubfoldersEnabled,
    categorySubfolders: projected.categorySubfolders,
    categoryDirectoryOverrides: projected.categoryDirectoryOverrides,
    downloadCategories,
  };
};

export const resolveCategoryDestination = async (
  settings: DownloadLocationSettings,
  category: DownloadCategory
): Promise<string> => {
  const base = settings.baseDownloadFolder.trim() || '~/Downloads';
  const expandedBase = await expandTilde(base);
  if (!settings.categorySubfoldersEnabled) return expandedBase;

  if (Array.isArray(settings.downloadCategories) && settings.downloadCategories.length > 0) {
    const matched = settings.downloadCategories.find(rule => rule.id === category)
      ?? settings.downloadCategories.find(rule => rule.id === 'Other')
      ?? createDefaultDownloadCategories().find(rule => rule.id === 'Other');
    if (matched) {
      const override = matched.directoryOverride?.trim();
      if (override) return expandTilde(override);
      const subfolder = normalizeCategorySubfolder(matched.subfolder, matched.isBuiltIn ? matched.id : '');
      if (!subfolder) return expandedBase;
      return join(expandedBase, ...subfolder.split('/').filter(Boolean));
    }
  }

  const directOverride = hasOwn(settings.categoryDirectoryOverrides, category)
    ? settings.categoryDirectoryOverrides[category]?.trim()
    : undefined;
  if (directOverride) return expandTilde(directOverride);

  const fallbackSubfolder = hasOwn(DEFAULT_CATEGORY_SUBFOLDERS, category)
    ? DEFAULT_CATEGORY_SUBFOLDERS[category]
    : DEFAULT_CATEGORY_SUBFOLDERS.Other;
  const persistedValue = hasOwn(settings.categorySubfolders, category)
    ? settings.categorySubfolders[category]
    : fallbackSubfolder;
  const subfolder = normalizeCategorySubfolder(
    persistedValue,
    fallbackSubfolder
  );
  if (!subfolder) return expandedBase;
  return join(expandedBase, ...subfolder.split('/').filter(Boolean));
};

export const resolveDownloadFilePath = async (
  destination: string,
  fileName: string
): Promise<string> => {
  const expandedDest = await expandTilde(destination);
  return join(expandedDest, fileName);
};

export const downloadLocationEquals = (
  leftDirectory: string,
  leftFileName: string,
  rightDirectory: string,
  rightFileName: string,
  os: string
): boolean => {
  const normalize = (value: string) => {
    const slashPath = value.replace(/\\/g, '/');
    // Collapse redundant separators without destroying a Windows UNC prefix.
    // Destination strings can come from legacy settings as well as the folder
    // picker, so lexical equality must not miss the same filesystem target.
    const leadingSeparators = slashPath.match(/^\/+/);
    const leadingCount = leadingSeparators ? leadingSeparators[0].length : 0;
    const prefix = os === 'windows' && leadingCount >= 2 ? '//' : leadingCount > 0 ? '/' : '';
    const normalized = `${prefix}${slashPath.slice(leadingCount).replace(/\/{2,}/g, '/')}`.replace(/\/+$/, '');
    if (os === 'windows') {
      return normalized.toLowerCase();
    }
    if (os === 'macos' || os === 'darwin') {
      return normalized.normalize('NFC').toLowerCase();
    }
    return normalized;
  };
  return normalize(`${leftDirectory}/${leftFileName}`)
    === normalize(`${rightDirectory}/${rightFileName}`);
};
