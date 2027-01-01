import type { TFunction } from 'i18next';
import type { DownloadCategory } from '../bindings/DownloadCategory';
import type { DownloadCategoryRule } from '../bindings/DownloadCategoryRule';

export type BuiltInCategoryId =
  | 'Musics'
  | 'Movies'
  | 'Compressed'
  | 'Documents'
  | 'Pictures'
  | 'Applications'
  | 'Torrents'
  | 'Other';

export const BUILT_IN_CATEGORY_IDS: readonly BuiltInCategoryId[] = [
  'Musics',
  'Movies',
  'Compressed',
  'Documents',
  'Pictures',
  'Applications',
  'Torrents',
  'Other',
] as const;

export const MAX_CUSTOM_CATEGORIES = 50;
export const MAX_EXTENSIONS_PER_CATEGORY = 64;
export const MAX_CATEGORY_NAME_CHARS = 48;
export const MAX_CATEGORY_ID_LEN = 64;

export type CategoryIconId =
  | 'music'
  | 'film'
  | 'archive'
  | 'file-text'
  | 'image'
  | 'box'
  | 'magnet'
  | 'file-question'
  | 'book-open'
  | 'code'
  | 'file-code'
  | 'type'
  | 'palette'
  | 'folder'
  | 'database'
  | 'terminal'
  | 'globe'
  | 'gamepad'
  | 'cpu'
  | 'sparkles';

export type CategoryColorId =
  | 'pink'
  | 'red'
  | 'amber'
  | 'blue'
  | 'purple'
  | 'indigo'
  | 'violet'
  | 'slate'
  | 'emerald'
  | 'sky'
  | 'teal'
  | 'orange'
  | 'rose';

export const CATEGORY_ICON_IDS: readonly CategoryIconId[] = [
  'folder',
  'book-open',
  'file-text',
  'code',
  'file-code',
  'type',
  'palette',
  'image',
  'music',
  'film',
  'archive',
  'box',
  'magnet',
  'database',
  'terminal',
  'globe',
  'gamepad',
  'cpu',
  'sparkles',
  'file-question',
] as const;

export interface CategoryColorOption {
  id: CategoryColorId;
  textClass: string;
  badgeClass: string;
  swatchClass: string;
}

export const CATEGORY_COLOR_OPTIONS: readonly CategoryColorOption[] = [
  { id: 'sky', textClass: 'text-sky-600 dark:text-sky-400', badgeClass: 'bg-sky-500/12 text-sky-700 dark:text-sky-400 border-sky-500/25', swatchClass: 'bg-sky-500 dark:bg-sky-400' },
  { id: 'emerald', textClass: 'text-emerald-600 dark:text-emerald-400', badgeClass: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 border-emerald-500/25', swatchClass: 'bg-emerald-500 dark:bg-emerald-400' },
  { id: 'blue', textClass: 'text-blue-600 dark:text-blue-400', badgeClass: 'bg-blue-500/12 text-blue-700 dark:text-blue-400 border-blue-500/25', swatchClass: 'bg-blue-500 dark:bg-blue-400' },
  { id: 'indigo', textClass: 'text-indigo-600 dark:text-indigo-400', badgeClass: 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-400 border-indigo-500/25', swatchClass: 'bg-indigo-500 dark:bg-indigo-400' },
  { id: 'violet', textClass: 'text-violet-600 dark:text-violet-400', badgeClass: 'bg-violet-500/12 text-violet-700 dark:text-violet-400 border-violet-500/25', swatchClass: 'bg-violet-500 dark:bg-violet-400' },
  { id: 'purple', textClass: 'text-purple-600 dark:text-purple-400', badgeClass: 'bg-purple-500/12 text-purple-700 dark:text-purple-400 border-purple-500/25', swatchClass: 'bg-purple-500 dark:bg-purple-400' },
  { id: 'pink', textClass: 'text-pink-600 dark:text-pink-400', badgeClass: 'bg-pink-500/12 text-pink-700 dark:text-pink-400 border-pink-500/25', swatchClass: 'bg-pink-500 dark:bg-pink-400' },
  { id: 'rose', textClass: 'text-rose-600 dark:text-rose-400', badgeClass: 'bg-rose-500/12 text-rose-700 dark:text-rose-400 border-rose-500/25', swatchClass: 'bg-rose-500 dark:bg-rose-400' },
  { id: 'red', textClass: 'text-red-600 dark:text-red-400', badgeClass: 'bg-red-500/12 text-red-700 dark:text-red-400 border-red-500/25', swatchClass: 'bg-red-500 dark:bg-red-400' },
  { id: 'orange', textClass: 'text-orange-600 dark:text-orange-400', badgeClass: 'bg-orange-500/12 text-orange-700 dark:text-orange-400 border-orange-500/25', swatchClass: 'bg-orange-500 dark:bg-orange-400' },
  { id: 'amber', textClass: 'text-amber-700 dark:text-amber-400', badgeClass: 'bg-amber-500/12 text-amber-700 dark:text-amber-400 border-amber-500/25', swatchClass: 'bg-amber-500' },
  { id: 'teal', textClass: 'text-teal-600 dark:text-teal-400', badgeClass: 'bg-teal-500/12 text-teal-700 dark:text-teal-400 border-teal-500/25', swatchClass: 'bg-teal-500 dark:bg-teal-400' },
  { id: 'slate', textClass: 'text-slate-600 dark:text-slate-400', badgeClass: 'bg-slate-500/12 text-slate-700 dark:text-slate-400 border-slate-500/25', swatchClass: 'bg-slate-500 dark:bg-slate-400' },
] as const;

const CATEGORY_COLOR_MAP = new Map<string, CategoryColorOption>(
  CATEGORY_COLOR_OPTIONS.map(option => [option.id, option])
);

const ALLOWED_ICON_IDS = new Set<string>(CATEGORY_ICON_IDS);
const ALLOWED_COLOR_IDS = new Set<string>(CATEGORY_COLOR_OPTIONS.map(option => option.id));

export interface CategoryPreset {
  key: 'ebooks' | 'markdown' | 'code' | 'pdf' | 'fontsGraphics';
  name: string;
  subfolder: string;
  extensions: string[];
  icon: CategoryIconId;
  color: CategoryColorId;
}

export const CATEGORY_PRESETS: readonly CategoryPreset[] = [
  {
    key: 'ebooks',
    name: 'Ebooks',
    subfolder: 'Ebooks',
    extensions: ['epub', 'mobi', 'azw3'],
    icon: 'book-open',
    color: 'emerald',
  },
  {
    key: 'markdown',
    name: 'Markdown',
    subfolder: 'Markdown',
    extensions: ['md', 'markdown'],
    icon: 'file-text',
    color: 'sky',
  },
  {
    key: 'code',
    name: 'Code',
    subfolder: 'Code',
    extensions: ['py', 'rs', 'js', 'ts', 'toml', 'json'],
    icon: 'code',
    color: 'teal',
  },
  {
    key: 'pdf',
    name: 'PDF',
    subfolder: 'PDF',
    extensions: ['pdf'],
    icon: 'file-text',
    color: 'rose',
  },
  {
    key: 'fontsGraphics',
    name: 'Fonts & Graphics',
    subfolder: 'Fonts & Graphics',
    extensions: ['ttf', 'otf', 'woff2', 'svg', 'psd', 'ai'],
    icon: 'palette',
    color: 'orange',
  },
] as const;

const DEFAULT_BUILT_IN_SPECS: ReadonlyArray<{
  id: BuiltInCategoryId;
  icon: CategoryIconId;
  color: CategoryColorId;
  extensions: readonly string[];
}> = [
  {
    id: 'Musics',
    icon: 'music',
    color: 'pink',
    extensions: ['mp3', 'wav', 'aac', 'flac', 'ogg', 'm4a', 'wma', 'alac', 'ape', 'mid', 'midi'],
  },
  {
    id: 'Movies',
    icon: 'film',
    color: 'red',
    extensions: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v', 'mpeg', 'mpg', '3gp', 'ts', 'vob'],
  },
  {
    id: 'Compressed',
    icon: 'archive',
    color: 'amber',
    extensions: ['zip', 'rar', '7z', 'tar', 'gz', 'xz', 'bz2', 'lz', 'lzma', 'zst', 'iso', 'cab', 'tgz', 'tbz', 'z', 'sit', 'sitx'],
  },
  {
    id: 'Documents',
    icon: 'file-text',
    color: 'blue',
    extensions: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'rtf', 'csv', 'md', 'epub', 'mobi', 'azw3'],
  },
  {
    id: 'Pictures',
    icon: 'image',
    color: 'purple',
    extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'tiff', 'svg', 'ico', 'heic', 'raw', 'psd', 'ai'],
  },
  {
    id: 'Applications',
    icon: 'box',
    color: 'indigo',
    extensions: ['exe', 'msi', 'bat', 'cmd', 'app', 'dmg', 'pkg', 'apk', 'appx', 'deb', 'rpm', 'appimage', 'run', 'sh', 'bin', 'jar'],
  },
  {
    id: 'Torrents',
    icon: 'magnet',
    color: 'violet',
    extensions: ['torrent'],
  },
  {
    id: 'Other',
    icon: 'file-question',
    color: 'slate',
    extensions: [],
  },
];

export const createDefaultDownloadCategories = (): DownloadCategoryRule[] =>
  DEFAULT_BUILT_IN_SPECS.map(spec => ({
    id: spec.id,
    name: '',
    isBuiltIn: true,
    extensions: [...spec.extensions],
    subfolder: spec.id,
    icon: spec.icon,
    color: spec.color,
  }));

export const DEFAULT_DOWNLOAD_CATEGORIES: readonly DownloadCategoryRule[] =
  createDefaultDownloadCategories();

const DEFAULT_BUILT_IN_MAP = new Map<string, DownloadCategoryRule>(
  DEFAULT_DOWNLOAD_CATEGORIES.map(rule => [rule.id, rule])
);

const BUILT_IN_IDS_LOWER = new Set<string>(
  BUILT_IN_CATEGORY_IDS.map(id => id.toLowerCase())
);

export const isBuiltInCategoryId = (id: string): id is BuiltInCategoryId =>
  DEFAULT_BUILT_IN_MAP.has(id);

export const normalizeExtensionToken = (raw: string): string | null => {
  const trimmed = raw.trim().replace(/^\.+/, '');
  if (!trimmed || trimmed.length > 32 || trimmed.includes('..')) return null;
  // Validate ASCII characters before lowercasing so Unicode case folds such as
  // U+212A (Kelvin sign) cannot diverge from Rust's to_ascii_lowercase().
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._+-]{0,30}[A-Za-z0-9+])?$/.test(trimmed)) return null;
  const dotCount = (trimmed.match(/\./g) ?? []).length;
  if (dotCount > 2) return null;
  return trimmed.toLowerCase();
};

export const parseExtensionTokens = (raw: string): { valid: string[]; invalid: string[] } => {
  const parts = raw
    .split(/[\s,;]+/)
    .map(part => part.trim())
    .filter(Boolean);
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const normalized = normalizeExtensionToken(part);
    if (!normalized) {
      invalid.push(part);
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      valid.push(normalized);
    }
  }
  return { valid, invalid };
};

export const normalizeCategoryName = (raw: string): string => {
  const stripped = raw
    .trim()
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  const scalarChars = Array.from(stripped).filter(ch => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0xd800 || code > 0xdfff;
  });
  return scalarChars.slice(0, MAX_CATEGORY_NAME_CHARS).join('').trim();
};

export const isValidCustomCategoryId = (id: string): boolean =>
  id.length > 0
  && id.length <= MAX_CATEGORY_ID_LEN
  && /^custom:[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)
  && !BUILT_IN_IDS_LOWER.has(id.toLowerCase());

export const createCustomCategoryId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `custom:${crypto.randomUUID()}`;
  }
  return `custom:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

const WINDOWS_RESERVED_SEGMENT_RE =
  /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])\s*(?:\..*)?$/i;

const ILLEGAL_SUBFOLDER_SEGMENT_RE = /[<>:"|?*\u0000-\u001f\u007f-\u009f]/;

export const isExplicitDestinationPath = (value: string): boolean =>
  /^(?:~(?:[\\/]|$)|\/|\\|[a-zA-Z]:[\\/])/.test(value.trim());

export const normalizeRelativeCategorySubfolder = (
  value: string,
  fallback: string
): string => {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const parts = trimmed
    .replace(/\\/g, '/')
    .split('/')
    .map(rawPart =>
      rawPart
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
        .trim()
        .replace(/[. ]+$/g, '')
        .trim()
    )
    .filter(
      part =>
        part.length > 0
        && part !== '.'
        && part !== '..'
        && !ILLEGAL_SUBFOLDER_SEGMENT_RE.test(part)
    )
    .map(part => (WINDOWS_RESERVED_SEGMENT_RE.test(part) ? `category-${part}` : part));
  return parts.join('/') || fallback;
};

export const sanitizeCategorySubfolderSuggestion = (name: string): string => {
  const cleaned = name
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[ .-]+|[ .-]+$/g, '');
  if (!cleaned) return 'Custom';
  return normalizeRelativeCategorySubfolder(cleaned, 'Custom') || 'Custom';
};

const sanitizeIcon = (icon: unknown, fallback: CategoryIconId): CategoryIconId =>
  typeof icon === 'string' && ALLOWED_ICON_IDS.has(icon)
    ? (icon as CategoryIconId)
    : fallback;

const sanitizeColor = (color: unknown, fallback: CategoryColorId): CategoryColorId =>
  typeof color === 'string' && ALLOWED_COLOR_IDS.has(color)
    ? (color as CategoryColorId)
    : fallback;

const normalizeDedupExtensions = (raw: readonly unknown[]): string[] => {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const normalized = normalizeExtensionToken(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= MAX_EXTENSIONS_PER_CATEGORY) break;
  }
  return out;
};

export const sanitizeDownloadCategories = (
  rawRules: unknown,
  legacySubfolders: Record<string, string> = {},
  legacyOverrides: Record<string, string> = {}
): DownloadCategoryRule[] => {
  const defaults = createDefaultDownloadCategories();
  const providedBuiltIns = new Map<string, DownloadCategoryRule>();
  const customRules: DownloadCategoryRule[] = [];
  const seenIds = new Set<string>();

  if (Array.isArray(rawRules)) {
    for (const candidate of rawRules) {
      if (!candidate || typeof candidate !== 'object') continue;
      const entry = candidate as Partial<DownloadCategoryRule>;
      const trimmedId = typeof entry.id === 'string' ? entry.id.trim() : '';
      const idLower = trimmedId.toLowerCase();
      if (!trimmedId || seenIds.has(idLower)) continue;

      const builtInDefault = DEFAULT_BUILT_IN_MAP.get(trimmedId);
      if (builtInDefault) {
        const rawSubfolder = typeof entry.subfolder === 'string'
          ? entry.subfolder
          : builtInDefault.subfolder;
        const override = typeof entry.directoryOverride === 'string' && entry.directoryOverride.trim()
          ? entry.directoryOverride.trim()
          : undefined;
        const extensions = trimmedId === 'Other'
          ? []
          : Array.isArray(entry.extensions)
            ? normalizeDedupExtensions(entry.extensions)
            : [...builtInDefault.extensions];

        seenIds.add(idLower);
        providedBuiltIns.set(builtInDefault.id, {
          id: builtInDefault.id,
          name: '',
          isBuiltIn: true,
          extensions,
          subfolder: normalizeRelativeCategorySubfolder(rawSubfolder, builtInDefault.subfolder),
          ...(override ? { directoryOverride: override } : {}),
          icon: sanitizeIcon(entry.icon, builtInDefault.icon as CategoryIconId),
          color: sanitizeColor(entry.color, builtInDefault.color as CategoryColorId),
        });
      } else if (customRules.length < MAX_CUSTOM_CATEGORIES && isValidCustomCategoryId(trimmedId)) {
        const name = normalizeCategoryName(typeof entry.name === 'string' ? entry.name : '');
        if (!name) continue;
        const fallbackSub = sanitizeCategorySubfolderSuggestion(name) || 'Custom';
        const rawSubfolder = typeof entry.subfolder === 'string' ? entry.subfolder : fallbackSub;
        const override = typeof entry.directoryOverride === 'string' && entry.directoryOverride.trim()
          ? entry.directoryOverride.trim()
          : undefined;
        const extensions = Array.isArray(entry.extensions)
          ? normalizeDedupExtensions(entry.extensions)
          : [];

        seenIds.add(idLower);
        customRules.push({
          id: trimmedId,
          name,
          isBuiltIn: false,
          extensions,
          subfolder: normalizeRelativeCategorySubfolder(rawSubfolder, fallbackSub),
          ...(override ? { directoryOverride: override } : {}),
          icon: sanitizeIcon(entry.icon, 'folder'),
          color: sanitizeColor(entry.color, 'sky'),
        });
      }
    }
  }

  // Enforce unique extension ownership globally, preferring custom categories
  // over built-ins if manually edited state contains duplicates.
  const claimed = new Set<string>();
  for (const rule of customRules) {
    rule.extensions = rule.extensions.filter(ext => {
      if (claimed.has(ext)) return false;
      claimed.add(ext);
      return true;
    });
  }

  const result: DownloadCategoryRule[] = [];
  let otherRule: DownloadCategoryRule | null = null;

  for (const defaultRule of defaults) {
    const provided = providedBuiltIns.get(defaultRule.id);
    let rule: DownloadCategoryRule;
    if (provided) {
      rule = provided;
    } else {
      const hasLegacySub = Object.prototype.hasOwnProperty.call(legacySubfolders, defaultRule.id);
      const legacySub = hasLegacySub ? legacySubfolders[defaultRule.id] : defaultRule.subfolder;
      const legacyOverride = legacyOverrides[defaultRule.id]?.trim();
      rule = {
        ...defaultRule,
        extensions: [...defaultRule.extensions],
        subfolder: normalizeRelativeCategorySubfolder(legacySub, defaultRule.subfolder),
        ...(legacyOverride ? { directoryOverride: legacyOverride } : {}),
      };
    }

    if (rule.id === 'Other') {
      rule.extensions = [];
      otherRule = rule;
    } else {
      rule.extensions = rule.extensions.filter(ext => {
        if (claimed.has(ext)) return false;
        claimed.add(ext);
        return true;
      });
      result.push(rule);
    }
  }

  result.push(...customRules);
  if (otherRule) result.push(otherRule);
  return result;
};

export const projectCategoryMaps = (
  categories: readonly DownloadCategoryRule[]
): {
  categorySubfolders: Record<string, string>;
  categoryDirectoryOverrides: Record<string, string>;
} => {
  const categorySubfolders: Record<string, string> = {};
  const categoryDirectoryOverrides: Record<string, string> = {};
  for (const category of categories) {
    categorySubfolders[category.id] = category.subfolder;
    const override = category.directoryOverride?.trim();
    if (override) {
      categoryDirectoryOverrides[category.id] = override;
    }
  }
  return { categorySubfolders, categoryDirectoryOverrides };
};

export interface ExtensionConflict {
  extension: string;
  ownerId: string;
  ownerRule: DownloadCategoryRule;
}

export const findExtensionConflicts = (
  extensions: readonly string[],
  targetCategoryId: string | null,
  categories: readonly DownloadCategoryRule[]
): ExtensionConflict[] => {
  const normalizedTarget = targetCategoryId ?? '';
  const ownerByExt = new Map<string, DownloadCategoryRule>();
  for (const rule of categories) {
    if (rule.id === 'Other' || rule.id === normalizedTarget) continue;
    for (const ext of rule.extensions) {
      ownerByExt.set(ext.toLowerCase(), rule);
    }
  }

  const conflicts: ExtensionConflict[] = [];
  const seen = new Set<string>();
  for (const rawExt of extensions) {
    const ext = normalizeExtensionToken(rawExt);
    if (!ext || seen.has(ext)) continue;
    seen.add(ext);
    const owner = ownerByExt.get(ext);
    if (owner) {
      conflicts.push({ extension: ext, ownerId: owner.id, ownerRule: owner });
    }
  }
  return conflicts;
};

export const applyCategoryExtensions = (
  categories: readonly DownloadCategoryRule[],
  targetCategoryId: string,
  nextExtensions: readonly string[]
): DownloadCategoryRule[] => {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of nextExtensions) {
    const ext = normalizeExtensionToken(raw);
    if (!ext || seen.has(ext)) continue;
    seen.add(ext);
    normalized.push(ext);
    if (normalized.length >= MAX_EXTENSIONS_PER_CATEGORY) break;
  }
  const claimedByTarget = new Set(normalized);

  return categories.map(rule => {
    if (rule.id === targetCategoryId) {
      return {
        ...rule,
        extensions: rule.id === 'Other' ? [] : normalized,
      };
    }
    if (rule.id === 'Other') return rule;
    const filtered = rule.extensions.filter(ext => !claimedByTarget.has(ext));
    return filtered.length === rule.extensions.length
      ? rule
      : { ...rule, extensions: filtered };
  });
};

const extractCandidateExtensions = (fileName: string): string[] => {
  const leaf = fileName.trim().replace(/\\/g, '/').split('/').pop()?.trim() ?? '';
  if (!leaf) return [];
  const trimmed = leaf.replace(/^\.+/, '');
  const parts = trimmed.split('.');
  if (parts.length < 2) return [];

  const candidates: string[] = [];
  const maxDepth = Math.min(3, parts.length - 1);
  for (let depth = maxDepth; depth >= 1; depth -= 1) {
    const suffixParts = parts.slice(parts.length - depth);
    if (suffixParts.some(part => !part)) continue;
    const normalized = normalizeExtensionToken(suffixParts.join('.'));
    if (normalized && !candidates.includes(normalized)) {
      candidates.push(normalized);
    }
  }
  return candidates;
};

export const matchedExtensionForFileName = (
  fileName: string,
  categories: readonly DownloadCategoryRule[] = DEFAULT_DOWNLOAD_CATEGORIES
): string | null => {
  const candidates = extractCandidateExtensions(fileName);
  if (candidates.length === 0) return null;

  for (const candidate of candidates) {
    for (const rule of categories) {
      if (rule.id === 'Other') continue;
      if (rule.extensions.some(ext => ext.toLowerCase() === candidate)) {
        return candidate;
      }
    }
  }
  return null;
};

export const classifyFileCategory = (
  fileName: string,
  isTorrent = false,
  categories: readonly DownloadCategoryRule[] = DEFAULT_DOWNLOAD_CATEGORIES
): DownloadCategory => {
  if (isTorrent) {
    return 'Torrents';
  }
  const candidates = extractCandidateExtensions(fileName);
  if (candidates.length === 0) return 'Other';

  for (const candidate of candidates) {
    for (const rule of categories) {
      if (rule.id === 'Other') continue;
      if (rule.extensions.some(ext => ext.toLowerCase() === candidate)) {
        return rule.id;
      }
    }
  }
  return 'Other';
};

export const resolveEffectiveCategoryId = (
  categoryId: string,
  categories: readonly DownloadCategoryRule[]
): DownloadCategory =>
  categories.some(rule => rule.id === categoryId) ? categoryId : 'Other';

export const getCategoryRule = (
  categoryId: string,
  categories: readonly DownloadCategoryRule[]
): DownloadCategoryRule | undefined =>
  categories.find(rule => rule.id === categoryId)
  ?? categories.find(rule => rule.id === 'Other');

export const effectiveBuiltInDefaultExtensions = (
  builtInId: string,
  categories: readonly DownloadCategoryRule[] = DEFAULT_DOWNLOAD_CATEGORIES
): string[] => {
  const builtIn = DEFAULT_BUILT_IN_MAP.get(builtInId);
  if (!builtIn) return [];
  const claimedByCustom = new Set<string>();
  for (const rule of categories) {
    if (!rule.isBuiltIn) {
      for (const ext of rule.extensions) claimedByCustom.add(ext.toLowerCase());
    }
  }
  return builtIn.extensions.filter(ext => !claimedByCustom.has(ext.toLowerCase()));
};

export const restoreOrphanedBuiltInExtensions = (
  removedExtensions: readonly string[],
  remainingCategories: readonly DownloadCategoryRule[]
): DownloadCategoryRule[] => {
  if (removedExtensions.length === 0) return [...remainingCategories];
  const currentlyClaimed = new Set<string>();
  for (const rule of remainingCategories) {
    if (rule.id === 'Other') continue;
    for (const ext of rule.extensions) currentlyClaimed.add(ext.toLowerCase());
  }

  const defaultOwnerByExt = new Map<string, string>();
  for (const builtIn of DEFAULT_DOWNLOAD_CATEGORIES) {
    if (builtIn.id === 'Other') continue;
    for (const ext of builtIn.extensions) {
      defaultOwnerByExt.set(ext.toLowerCase(), builtIn.id);
    }
  }

  const additionsByBuiltIn = new Map<string, string[]>();
  for (const rawExt of removedExtensions) {
    const ext = normalizeExtensionToken(rawExt);
    if (!ext || currentlyClaimed.has(ext)) continue;
    const defaultOwner = defaultOwnerByExt.get(ext);
    if (!defaultOwner) continue;
    const list = additionsByBuiltIn.get(defaultOwner) ?? [];
    if (!list.includes(ext)) list.push(ext);
    additionsByBuiltIn.set(defaultOwner, list);
  }

  if (additionsByBuiltIn.size === 0) return [...remainingCategories];

  return remainingCategories.map(rule => {
    const toRestore = additionsByBuiltIn.get(rule.id);
    if (!toRestore?.length) return rule;
    const existing = new Set(rule.extensions.map(ext => ext.toLowerCase()));
    const merged = [
      ...rule.extensions,
      ...toRestore.filter(ext => !existing.has(ext)),
    ].slice(0, MAX_EXTENSIONS_PER_CATEGORY);
    return { ...rule, extensions: merged };
  });
};

export const isBuiltInCategoryModified = (
  rule: DownloadCategoryRule,
  categories?: readonly DownloadCategoryRule[]
): boolean => {
  const builtIn = DEFAULT_BUILT_IN_MAP.get(rule.id);
  if (!builtIn) return false;
  if (rule.subfolder !== builtIn.subfolder) return true;
  if (Boolean(rule.directoryOverride?.trim())) return true;
  const expectedExtensions = categories
    ? effectiveBuiltInDefaultExtensions(rule.id, categories)
    : builtIn.extensions;
  if (rule.extensions.length !== expectedExtensions.length) return true;
  const expected = new Set(expectedExtensions);
  return rule.extensions.some(ext => !expected.has(ext));
};

export const getCategoryColorOption = (colorId?: string): CategoryColorOption =>
  (colorId && CATEGORY_COLOR_MAP.get(colorId)) || CATEGORY_COLOR_MAP.get('slate')!;

export const getBuiltInCategoryLabel = (
  categoryId: string,
  t: TFunction
): string => {
  switch (categoryId) {
    case 'Musics': return t($ => $.navigation.categories.musics);
    case 'Movies': return t($ => $.navigation.categories.movies);
    case 'Compressed': return t($ => $.navigation.categories.compressed);
    case 'Documents': return t($ => $.navigation.categories.documents);
    case 'Pictures': return t($ => $.navigation.categories.pictures);
    case 'Applications': return t($ => $.navigation.categories.applications);
    case 'Torrents': return t($ => $.navigation.categories.torrents);
    default: return t($ => $.navigation.categories.other);
  }
};

export const getCategoryDisplayName = (
  categoryId: string,
  categories: readonly DownloadCategoryRule[],
  t: TFunction
): string => {
  const matched = categories.find(rule => rule.id === categoryId);
  if (matched) {
    return matched.isBuiltIn
      ? getBuiltInCategoryLabel(matched.id, t)
      : matched.name;
  }
  if (isBuiltInCategoryId(categoryId)) {
    return getBuiltInCategoryLabel(categoryId, t);
  }
  return t($ => $.navigation.categories.other);
};
