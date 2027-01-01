import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  FolderOpen,
  Info,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import type { DownloadCategoryRule } from '../../bindings/DownloadCategoryRule';
import { flushSettingsPersistence, useSettingsStore, type SettingsState } from '../../store/useSettingsStore';
import { useDownloadStore } from '../../store/useDownloadStore';
import { localeDirection, localePluralVariant, resolveAppLocale } from '../../i18n/locales';
import {
  CATEGORY_COLOR_OPTIONS,
  CATEGORY_PRESETS,
  MAX_CATEGORY_NAME_CHARS,
  MAX_CUSTOM_CATEGORIES,
  MAX_EXTENSIONS_PER_CATEGORY,
  classifyFileCategory,
  findExtensionConflicts,
  getCategoryColorOption,
  getCategoryDisplayName,
  isBuiltInCategoryModified,
  isExplicitDestinationPath,
  normalizeCategoryName,
  parseExtensionTokens,
  sanitizeCategorySubfolderSuggestion,
  type CategoryColorId,
  type CategoryIconId,
  type CategoryPreset,
} from '../../utils/downloadCategories';
import {
  CATEGORY_ICON_OPTIONS,
  getCategoryIconComponent,
} from '../categoryIcons';
import {
  DEFAULT_CATEGORY_SUBFOLDERS,
  formatDerivedCategoryPath,
  normalizeCategorySubfolder,
  subfolderFromDerivedCategoryPath,
} from '../../utils/downloadLocations';

interface CategoryRulesSettingsCardProps {
  settings: SettingsState;
  onBrowseFolder: (currentPath: string) => Promise<string | null>;
  onToast: (message: string, variant?: 'success' | 'warning' | 'error' | 'info') => void;
}

interface ExtensionTagInputProps {
  id: string;
  extensions: string[];
  targetCategoryId: string | null;
  categories: readonly DownloadCategoryRule[];
  disabled?: boolean;
  draftValue?: string;
  onDraftChange?: (nextDraft: string) => void;
  externalError?: string | null;
  onClearExternalError?: () => void;
  resetKey?: number;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  onChange: (nextExtensions: string[]) => void;
  onCommitConflicts?: (conflicts: Array<{ ownerName: string; extensions: string[] }>) => void;
}

const isolateLtr = (value: string): string => `\u2066${value}\u2069`;

const ExtensionTagInput: React.FC<ExtensionTagInputProps> = ({
  id,
  extensions,
  targetCategoryId,
  categories,
  disabled = false,
  draftValue,
  onDraftChange,
  externalError,
  onClearExternalError,
  resetKey,
  inputRef: externalInputRef,
  onChange,
  onCommitConflicts,
}) => {
  const { t } = useTranslation();
  const [uncontrolledDraft, setUncontrolledDraft] = useState('');
  const draft = draftValue !== undefined ? draftValue : uncontrolledDraft;
  const setDraft = (next: string) => {
    if (onDraftChange) onDraftChange(next);
    else setUncontrolledDraft(next);
  };
  const [invalidFeedback, setInvalidFeedback] = useState<string | null>(null);
  const internalInputRef = useRef<HTMLInputElement>(null);
  const inputRef = externalInputRef ?? internalInputRef;

  useEffect(() => {
    if (resetKey === undefined) return;
    setUncontrolledDraft('');
    setInvalidFeedback(null);
  }, [resetKey]);

  useEffect(() => {
    if (draftValue === '' && invalidFeedback) {
      setInvalidFeedback(null);
    }
  }, [draftValue, invalidFeedback]);
  const activeError = externalError ?? invalidFeedback;
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;

  const draftParsed = useMemo(() => parseExtensionTokens(draft), [draft]);
  const previewExtensions = useMemo(
    () => Array.from(new Set([...extensions, ...draftParsed.valid])),
    [extensions, draftParsed.valid]
  );

  const groupedConflicts = useMemo(() => {
    const conflicts = findExtensionConflicts(
      targetCategoryId === null ? previewExtensions : draftParsed.valid,
      targetCategoryId,
      categories
    );
    const byOwner = new Map<string, { ownerName: string; extensions: string[] }>();
    for (const conflict of conflicts) {
      const ownerName = getCategoryDisplayName(conflict.ownerId, categories, t);
      const entry = byOwner.get(conflict.ownerId) ?? { ownerName, extensions: [] };
      entry.extensions.push(`.${conflict.extension}`);
      byOwner.set(conflict.ownerId, entry);
    }
    return Array.from(byOwner.values());
  }, [categories, draftParsed.valid, previewExtensions, t, targetCategoryId]);

  const commitDraft = (rawValue: string) => {
    const trimmed = rawValue.trim();
    if (!trimmed) {
      setDraft('');
      setInvalidFeedback(null);
      return;
    }

    const { valid, invalid } = parseExtensionTokens(trimmed);
    if (invalid.length > 0 && valid.length === 0) {
      setInvalidFeedback(t($ => $.settings.locations.invalidExtensionError));
      return;
    }

    if (valid.length > 0) {
      const existing = new Set(extensions);
      const additions = valid.filter(ext => !existing.has(ext));
      if (extensions.length + additions.length > MAX_EXTENSIONS_PER_CATEGORY) {
        setInvalidFeedback(
          t($ => $.settings.locations.extensionLimitReached, { max: MAX_EXTENSIONS_PER_CATEGORY })
        );
        return;
      }
      if (additions.length > 0) {
        if (onCommitConflicts) {
          const conflicts = findExtensionConflicts(additions, targetCategoryId, categories);
          if (conflicts.length > 0) {
            const byOwner = new Map<string, { ownerName: string; extensions: string[] }>();
            for (const conflict of conflicts) {
              const ownerName = getCategoryDisplayName(conflict.ownerId, categories, t);
              const entry = byOwner.get(conflict.ownerId) ?? { ownerName, extensions: [] };
              entry.extensions.push(`.${conflict.extension}`);
              byOwner.set(conflict.ownerId, entry);
            }
            onCommitConflicts(Array.from(byOwner.values()));
          }
        }
        onChange([...extensions, ...additions]);
      }
    }

    if (invalid.length > 0) {
      setDraft(invalid.join(' '));
      setInvalidFeedback(t($ => $.settings.locations.invalidExtensionError));
    } else {
      setDraft('');
      setInvalidFeedback(null);
    }
  };

  const handleRemove = (extToRemove: string) => {
    onChange(extensions.filter(ext => ext !== extToRemove));
    setInvalidFeedback(null);
  };

  const describedBy = [hintId, activeError ? errorId : null].filter(Boolean).join(' ');

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-[11.5px] font-medium text-text-secondary">
          {t($ => $.settings.locations.categoryExtensions)}
        </label>
        <span className="text-[10.5px] text-text-muted tabular-nums">
          {extensions.length}/{MAX_EXTENSIONS_PER_CATEGORY}
        </span>
      </div>
      <p id={hintId} className="text-[11px] text-text-muted m-0">
        {t($ => $.settings.locations.categoryExtensionsHint)}
      </p>

      <div
        className={`category-ext-input-box ${activeError ? 'is-invalid' : ''} ${disabled ? 'opacity-60' : ''}`}
        onClick={() => {
          if (!disabled) inputRef.current?.focus();
        }}
      >
        {extensions.map(ext => (
          <span key={ext} className="category-ext-chip" dir="ltr">
            <span>.{ext}</span>
            <button
              type="button"
              disabled={disabled}
              onClick={event => {
                event.stopPropagation();
                handleRemove(ext);
              }}
              aria-label={t($ => $.settings.locations.removeExtension, { ext })}
              className="category-ext-chip-remove"
            >
              <X size={10} aria-hidden="true" />
            </button>
          </span>
        ))}
        <div className="flex items-center gap-1.5 flex-1 min-w-[140px]">
          <input
            ref={inputRef}
            id={id}
            type="text"
            dir={draft ? 'ltr' : 'auto'}
            value={draft}
            disabled={disabled}
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={activeError ? 'true' : 'false'}
            aria-describedby={describedBy}
            placeholder={
              extensions.length === 0
                ? t($ => $.settings.locations.categoryExtensionsPlaceholder)
                : '.ext'
            }
            onChange={event => {
              const next = event.target.value;
              setDraft(next);
              if (invalidFeedback) setInvalidFeedback(null);
              onClearExternalError?.();
            }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Enter' || event.key === ',' || event.key === ' ') {
                if (draft.trim()) {
                  event.preventDefault();
                  commitDraft(draft);
                } else if (event.key === 'Enter') {
                  event.preventDefault();
                }
              } else if (event.key === 'Backspace' && !draft && extensions.length > 0) {
                event.preventDefault();
                handleRemove(extensions[extensions.length - 1]);
              }
            }}
            onBlur={() => {
              if (draft.trim()) commitDraft(draft);
            }}
            onPaste={event => {
              const text = event.clipboardData.getData('text');
              if (text && /[\s,;]+/.test(text)) {
                event.preventDefault();
                commitDraft(`${draft} ${text}`);
              }
            }}
            className="category-ext-text-input"
          />
          {draft.trim() && (
            <button
              type="button"
              disabled={disabled}
              onMouseDown={event => event.preventDefault()}
              onClick={event => {
                event.stopPropagation();
                commitDraft(draft);
              }}
              className="app-button px-2 py-0.5 text-[11px] shrink-0"
            >
              {t($ => $.settings.locations.addExtension)}
            </button>
          )}
        </div>
      </div>

      {activeError && (
        <p id={errorId} role="alert" className="category-inline-error">
          <AlertCircle size={12} aria-hidden="true" className="shrink-0" />
          <span>{activeError}</span>
        </p>
      )}

      {groupedConflicts.length > 0 && (
        <div className="category-conflict-banner" role="status">
          <Info size={13} aria-hidden="true" className="shrink-0 mt-0.5" />
          <div className="flex flex-col gap-0.5">
            {groupedConflicts.map(conflict => (
              <span key={conflict.ownerName}>
                {t($ => $.settings.locations.extensionConflictNotice, {
                  extensions: isolateLtr(conflict.extensions.join(', ')),
                  owner: conflict.ownerName,
                })}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

interface CategoryDestinationInputProps {
  id: string;
  base: string;
  subfolder: string;
  defaultSubfolder: string;
  directoryOverride?: string;
  label: string;
  disabled?: boolean;
  onChangeSubfolder: (nextSubfolder: string) => void;
  onChangeOverride: (nextOverride: string | undefined) => void;
  onBrowse: () => void;
}

const CategoryDestinationInput: React.FC<CategoryDestinationInputProps> = ({
  id,
  base,
  subfolder,
  defaultSubfolder,
  directoryOverride,
  label,
  disabled = false,
  onChangeSubfolder,
  onChangeOverride,
  onBrowse,
}) => {
  const { t } = useTranslation();
  const displayPath = directoryOverride ?? formatDerivedCategoryPath(base, subfolder);
  const [localValue, setLocalValue] = useState<string | null>(null);
  const skipNextBlurRef = useRef(false);
  const value = localValue !== null ? localValue : displayPath;

  const commitPath = (rawValue: string) => {
    const trimmed = rawValue.trim();
    if (trimmed === displayPath.trim()) {
      setLocalValue(null);
      return;
    }
    const derivedSubfolder = subfolderFromDerivedCategoryPath(rawValue, base);
    if (!trimmed) {
      onChangeOverride(undefined);
      onChangeSubfolder('');
    } else if (derivedSubfolder !== null) {
      onChangeOverride(undefined);
      onChangeSubfolder(normalizeCategorySubfolder(derivedSubfolder, defaultSubfolder));
    } else if (!isExplicitDestinationPath(trimmed)) {
      onChangeOverride(undefined);
      onChangeSubfolder(normalizeCategorySubfolder(trimmed, defaultSubfolder));
    } else {
      onChangeOverride(trimmed);
    }
    setLocalValue(null);
  };

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-[11.5px] font-medium text-text-secondary">
        {t($ => $.settings.locations.categoryDestination)}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={id}
          type="text"
          dir="ltr"
          value={value}
          disabled={disabled}
          onFocus={() => {
            skipNextBlurRef.current = false;
            setLocalValue(displayPath);
          }}
          onChange={event => setLocalValue(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              event.currentTarget.blur();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              skipNextBlurRef.current = true;
              setLocalValue(null);
              event.currentTarget.blur();
            }
          }}
          onBlur={event => {
            if (skipNextBlurRef.current) {
              skipNextBlurRef.current = false;
              return;
            }
            commitPath(event.currentTarget.value);
          }}
          className="app-control flex-1 min-w-[200px] text-[12px] px-3 py-1.5 bg-surface-overlay/50 border-border-color/50 focus:border-accent focus:bg-surface-overlay disabled:opacity-60 disabled:cursor-not-allowed"
          aria-label={t($ => $.settings.locations.categorySubfolder, { category: label })}
        />
        <button
          type="button"
          onClick={onBrowse}
          disabled={disabled}
          className="app-button px-3 py-1.5 text-xs text-text-secondary hover:text-text-primary hover:bg-surface-overlay disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {t($ => $.settings.locations.customFolder)}
        </button>
        {directoryOverride && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              onChangeOverride(undefined);
              setLocalValue(null);
            }}
            className="app-button px-3 py-1.5 text-xs text-text-secondary hover:text-red-600 dark:hover:text-red-400 hover:bg-red-500/10 hover:border-red-500/30 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {t($ => $.settings.locations.useAutomatic)}
          </button>
        )}
      </div>
    </div>
  );
};

interface IconColorPickerProps {
  icon: CategoryIconId;
  color: CategoryColorId;
  disabled?: boolean;
  onChangeIcon: (icon: CategoryIconId) => void;
  onChangeColor: (color: CategoryColorId) => void;
}

const SELECTABLE_CATEGORY_ICONS = CATEGORY_ICON_OPTIONS.filter(opt => opt.id !== 'file-question');

const IconColorPicker: React.FC<IconColorPickerProps> = ({
  icon,
  color,
  disabled = false,
  onChangeIcon,
  onChangeColor,
}) => {
  const { t, i18n } = useTranslation();
  const pickerId = useId();
  const isRtl = localeDirection(resolveAppLocale(i18n?.language)) === 'rtl';
  const iconButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const colorButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleRadioGroupKeyDown = <T,>(
    event: React.KeyboardEvent<HTMLButtonElement>,
    options: readonly T[],
    currentIndex: number,
    onSelect: (option: T) => void,
    refs: React.RefObject<Array<HTMLButtonElement | null>>
  ) => {
    if (disabled || options.length === 0) return;
    let delta = 0;
    let targetIndex: number | null = null;
    if (event.key === 'ArrowRight') delta = isRtl ? -1 : 1;
    else if (event.key === 'ArrowLeft') delta = isRtl ? 1 : -1;
    else if (event.key === 'ArrowDown') delta = 1;
    else if (event.key === 'ArrowUp') delta = -1;
    else if (event.key === 'Home') targetIndex = 0;
    else if (event.key === 'End') targetIndex = options.length - 1;
    else return;

    event.preventDefault();
    const nextIndex = targetIndex ?? (currentIndex + delta + options.length) % options.length;
    onSelect(options[nextIndex]);
    refs.current[nextIndex]?.focus();
  };

  const activeIconIndex = Math.max(
    0,
    SELECTABLE_CATEGORY_ICONS.findIndex(opt => opt.id === icon)
  );
  const activeColorIndex = Math.max(
    0,
    CATEGORY_COLOR_OPTIONS.findIndex(opt => opt.id === color)
  );

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="flex flex-col gap-1.5">
        <span id={`${pickerId}-icon-label`} className="text-[11.5px] font-medium text-text-secondary">
          {t($ => $.settings.locations.categoryIcon)}
        </span>
        <div role="radiogroup" aria-labelledby={`${pickerId}-icon-label`} className="flex flex-wrap gap-1">
          {SELECTABLE_CATEGORY_ICONS.map((opt, index) => {
            const Icon = opt.icon;
            const active = icon === opt.id;
            return (
              <button
                key={opt.id}
                ref={el => { iconButtonRefs.current[index] = el; }}
                type="button"
                role="radio"
                disabled={disabled}
                aria-checked={active}
                tabIndex={index === activeIconIndex ? 0 : -1}
                aria-label={opt.label}
                title={opt.label}
                onClick={() => onChangeIcon(opt.id)}
                onKeyDown={event =>
                  handleRadioGroupKeyDown(
                    event,
                    SELECTABLE_CATEGORY_ICONS,
                    index,
                    next => onChangeIcon(next.id),
                    iconButtonRefs
                  )
                }
                className={`category-icon-btn ${active ? 'is-active' : ''}`}
              >
                <Icon size={14} aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <span id={`${pickerId}-color-label`} className="text-[11.5px] font-medium text-text-secondary">
          {t($ => $.settings.locations.categoryColor)}
        </span>
        <div role="radiogroup" aria-labelledby={`${pickerId}-color-label`} className="flex flex-wrap gap-1.5 pt-0.5">
          {CATEGORY_COLOR_OPTIONS.map((opt, index) => {
            const active = color === opt.id;
            return (
              <button
                key={opt.id}
                ref={el => { colorButtonRefs.current[index] = el; }}
                type="button"
                role="radio"
                disabled={disabled}
                aria-checked={active}
                tabIndex={index === activeColorIndex ? 0 : -1}
                aria-label={opt.id}
                title={opt.id}
                onClick={() => onChangeColor(opt.id)}
                onKeyDown={event =>
                  handleRadioGroupKeyDown(
                    event,
                    CATEGORY_COLOR_OPTIONS,
                    index,
                    next => onChangeColor(next.id),
                    colorButtonRefs
                  )
                }
                className={`category-swatch-btn ${active ? 'is-active' : ''}`}
              >
                <span className={`category-swatch-dot ${opt.swatchClass}`} aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export const CategoryRulesSettingsCard: React.FC<CategoryRulesSettingsCardProps> = ({
  settings,
  onBrowseFolder,
  onToast,
}) => {
  const { t, i18n } = useTranslation();
  const baseId = useId();
  const baseFolder = settings.baseDownloadFolder || '~/Downloads';
  const disabled = !settings.categorySubfoldersEnabled;
  const categories = settings.downloadCategories;

  const { downloads, reassignCategoriesToOther } = useDownloadStore(
    useShallow(state => ({
      downloads: state.downloads,
      reassignCategoriesToOther: state.reassignCategoriesToOther,
    }))
  );

  const downloadCountByCategory = useMemo(() => {
    const counts = new Map<string, number>();
    for (const download of downloads) {
      counts.set(download.category, (counts.get(download.category) ?? 0) + 1);
    }
    return counts;
  }, [downloads]);

  const builtInCount = useMemo(() => categories.filter(rule => rule.isBuiltIn).length, [categories]);
  const customCount = useMemo(() => categories.filter(rule => !rule.isBuiltIn).length, [categories]);

  // Inline composer state for creating a new custom category
  const [composerOpen, setComposerOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newNameTouched, setNewNameTouched] = useState(false);
  const [newSubfolder, setNewSubfolder] = useState('');
  const [newSubfolderEdited, setNewSubfolderEdited] = useState(false);
  const [newOverride, setNewOverride] = useState<string | undefined>(undefined);
  const [newExtensions, setNewExtensions] = useState<string[]>([]);
  const [newExtensionsDraft, setNewExtensionsDraft] = useState('');
  const [newExtensionsSubmitError, setNewExtensionsSubmitError] = useState<string | null>(null);
  const [composerExtResetKey, setComposerExtResetKey] = useState(0);
  const [rowExtResetKeys, setRowExtResetKeys] = useState<Record<string, number>>({});
  const [newIcon, setNewIcon] = useState<CategoryIconId>('folder');
  const [newColor, setNewColor] = useState<CategoryColorId>('emerald');
  const [isMutatingCategory, setIsMutatingCategory] = useState(false);
  const mutatingCategoryRef = useRef(false);
  const overrideRequestSeqRef = useRef<Map<string, number>>(new Map());
  const pendingComposerOverrideRef = useRef<{ seq: number; promise: Promise<string | null> } | null>(null);
  const composerNameRef = useRef<HTMLInputElement>(null);
  const composerExtensionsRef = useRef<HTMLInputElement>(null);

  // Live filename tester
  const [testFilename, setTestFilename] = useState('');

  // Confirmation dialogs
  const [pendingDelete, setPendingDelete] = useState<{
    rule: DownloadCategoryRule;
    downloadCount: number;
  } | null>(null);
  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const deleteDialogRef = useRef<HTMLDialogElement>(null);
  const resetDialogRef = useRef<HTMLDialogElement>(null);

  // Local rename draft state for custom categories
  const [renameDrafts, setRenameDrafts] = useState<Record<string, string>>({});
  const skipRenameBlurIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const dialog = deleteDialogRef.current;
    if (!dialog) return;
    if (pendingDelete && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    } else if (!pendingDelete && dialog.open) {
      dialog.close();
    }
  }, [pendingDelete]);

  useEffect(() => {
    const dialog = resetDialogRef.current;
    if (!dialog) return;
    if (resetDialogOpen && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    } else if (!resetDialogOpen && dialog.open) {
      dialog.close();
    }
  }, [resetDialogOpen]);

  const existingCategoryNamesLower = useMemo(() => {
    const set = new Set<string>();
    for (const rule of categories) {
      set.add(getCategoryDisplayName(rule.id, categories, t).trim().toLowerCase());
      if (rule.name) set.add(rule.name.trim().toLowerCase());
    }
    return set;
  }, [categories, t]);

  const normalizedNewName = normalizeCategoryName(newName);
  const newNameError = useMemo(() => {
    if (!newNameTouched) return null;
    if (!normalizedNewName) return t($ => $.settings.locations.categoryNameRequired);
    if (existingCategoryNamesLower.has(normalizedNewName.toLowerCase())) {
      return t($ => $.settings.locations.categoryNameDuplicate);
    }
    return null;
  }, [existingCategoryNamesLower, newNameTouched, normalizedNewName, t]);

  const resetComposer = () => {
    nextOverrideRequestSeq('__composer__');
    pendingComposerOverrideRef.current = null;
    setNewName('');
    setNewNameTouched(false);
    setNewSubfolder('');
    setNewSubfolderEdited(false);
    setNewOverride(undefined);
    setNewExtensions([]);
    setNewExtensionsDraft('');
    setNewExtensionsSubmitError(null);
    setComposerExtResetKey(prev => prev + 1);
    setNewIcon('folder');
    setNewColor('emerald');
  };

  const openComposer = () => {
    if (customCount >= MAX_CUSTOM_CATEGORIES) {
      onToast(t($ => $.settings.locations.categoryLimitReached, { max: MAX_CUSTOM_CATEGORIES }), 'warning');
      return;
    }
    resetComposer();
    setComposerOpen(true);
    window.requestAnimationFrame(() => composerNameRef.current?.focus());
  };

  const applyPreset = (preset: CategoryPreset) => {
    nextOverrideRequestSeq('__composer__');
    pendingComposerOverrideRef.current = null;
    setNewName(preset.name);
    setNewNameTouched(false);
    setNewSubfolder(preset.subfolder);
    setNewSubfolderEdited(false);
    setNewOverride(undefined);
    setNewExtensions([...preset.extensions]);
    setNewExtensionsDraft('');
    setNewExtensionsSubmitError(null);
    setComposerExtResetKey(prev => prev + 1);
    setNewIcon(preset.icon);
    setNewColor(preset.color);
    composerNameRef.current?.focus();
  };

  const nextOverrideRequestSeq = (key: string): number => {
    const next = (overrideRequestSeqRef.current.get(key) ?? 0) + 1;
    overrideRequestSeqRef.current.set(key, next);
    return next;
  };

  const approveTypedOverridePath = async (rawPath: string): Promise<string | null> => {
    const trimmed = rawPath.trim();
    if (!trimmed) return null;
    try {
      return await useSettingsStore.getState().approveDownloadRoot(trimmed);
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error), 'error');
      return null;
    }
  };

  const executeCategoryRemovalTransaction = async (
    targetIds: string[],
    mutateSettings: () => boolean | void
  ): Promise<boolean> => {
    if (mutatingCategoryRef.current) return false;
    mutatingCategoryRef.current = true;
    setIsMutatingCategory(true);
    try {
      const liveSettings = useSettingsStore.getState();
      const previousCategories = liveSettings.downloadCategories;
      const previousSubfolders = liveSettings.categorySubfolders;
      const previousOverrides = liveSettings.categoryDirectoryOverrides;
      const settingsSnapshot = {
        baseDownloadFolder: liveSettings.baseDownloadFolder,
        categorySubfoldersEnabled: liveSettings.categorySubfoldersEnabled,
        categorySubfolders: previousSubfolders,
        categoryDirectoryOverrides: previousOverrides,
        downloadCategories: previousCategories,
      };

      // Preserve approval for any directoryOverride on deleted categories that
      // existing downloads reference, so materialized paths stay authorized by
      // Rust's is_safe_path after the category rule is removed.
      const targetSet = new Set(targetIds);
      const currentDownloads = useDownloadStore.getState().downloads;
      const overridesToPreserve = new Set<string>();
      for (const rule of previousCategories) {
        if (!targetSet.has(rule.id)) continue;
        const overridePath = rule.directoryOverride?.trim();
        if (
          overridePath
          && currentDownloads.some(download => download.category === rule.id)
        ) {
          overridesToPreserve.add(overridePath);
        }
      }
      for (const overridePath of overridesToPreserve) {
        await useSettingsStore.getState().approveDownloadRoot(overridePath).catch(() => undefined);
      }

      // Remove the category rules from settings and durably persist them BEFORE
      // reassigning downloads so no concurrent download arrival can be
      // classified into a dying category ID.
      const mutated = mutateSettings();
      if (mutated === false) return false;
      try {
        await flushSettingsPersistence();
      } catch (persistError) {
        useSettingsStore.setState({
          downloadCategories: previousCategories,
          categorySubfolders: previousSubfolders,
          categoryDirectoryOverrides: previousOverrides,
        });
        throw persistError;
      }

      try {
        await reassignCategoriesToOther(targetIds, settingsSnapshot);
      } catch (reassignError) {
        useSettingsStore.setState({
          downloadCategories: previousCategories,
          categorySubfolders: previousSubfolders,
          categoryDirectoryOverrides: previousOverrides,
        });
        await flushSettingsPersistence().catch(() => undefined);
        throw reassignError;
      }
      return true;
    } finally {
      mutatingCategoryRef.current = false;
      setIsMutatingCategory(false);
    }
  };

  const handleCreateCategory = async (event: React.FormEvent) => {
    event.preventDefault();
    if (mutatingCategoryRef.current) return;
    setNewNameTouched(true);
    if (!normalizedNewName || existingCategoryNamesLower.has(normalizedNewName.toLowerCase())) {
      composerNameRef.current?.focus();
      return;
    }
    // Synchronously flush and validate any uncommitted text still in the
    // extensions input so clicking Create Category without pressing Enter never
    // silently drops extensions or accepts invalid tokens.
    let finalExtensions = newExtensions;
    if (newExtensionsDraft.trim()) {
      const parsed = parseExtensionTokens(newExtensionsDraft);
      if (parsed.invalid.length > 0) {
        setNewExtensionsSubmitError(t($ => $.settings.locations.invalidExtensionError));
        composerExtensionsRef.current?.focus();
        return;
      }
      const merged = Array.from(new Set([...newExtensions, ...parsed.valid]));
      if (merged.length > MAX_EXTENSIONS_PER_CATEGORY) {
        setNewExtensionsSubmitError(
          t($ => $.settings.locations.extensionLimitReached, { max: MAX_EXTENSIONS_PER_CATEGORY })
        );
        composerExtensionsRef.current?.focus();
        return;
      }
      finalExtensions = merged;
    }

    let resolvedOverride = newOverride;
    const pendingOverride = pendingComposerOverrideRef.current;
    if (pendingOverride) {
      mutatingCategoryRef.current = true;
      setIsMutatingCategory(true);
      try {
        const approved = await pendingOverride.promise;
        if (overrideRequestSeqRef.current.get('__composer__') === pendingOverride.seq) {
          resolvedOverride = approved ?? undefined;
        }
      } finally {
        mutatingCategoryRef.current = false;
        setIsMutatingCategory(false);
      }
    }

    const created = useSettingsStore.getState().addCustomCategory({
      name: normalizedNewName,
      extensions: finalExtensions,
      subfolder: newSubfolderEdited
        ? newSubfolder
        : sanitizeCategorySubfolderSuggestion(normalizedNewName),
      directoryOverride: resolvedOverride,
      icon: newIcon,
      color: newColor,
    });
    if (!created) {
      onToast(t($ => $.settings.locations.categoryLimitReached, { max: MAX_CUSTOM_CATEGORIES }), 'warning');
      return;
    }
    onToast(t($ => $.settings.locations.categoryCreatedToast, { name: created.name }), 'success');
    nextOverrideRequestSeq('__composer__');
    pendingComposerOverrideRef.current = null;
    resetComposer();
    setComposerOpen(false);
  };

  const handleDeleteCustomCategory = (rule: DownloadCategoryRule) => {
    if (mutatingCategoryRef.current) return;
    const liveCount = useDownloadStore
      .getState()
      .downloads.filter(download => download.category === rule.id).length;
    if (liveCount > 0) {
      setPendingDelete({ rule, downloadCount: liveCount });
      return;
    }
    void executeCategoryRemovalTransaction(
      [rule.id],
      () => useSettingsStore.getState().removeCustomCategory(rule.id)
    )
      .then(removed => {
        if (removed) {
          onToast(t($ => $.settings.locations.categoryDeletedToast, { name: rule.name }), 'success');
        }
      })
      .catch(error => {
        onToast(error instanceof Error ? error.message : String(error), 'error');
      });
  };

  const confirmDeleteCustomCategory = async () => {
    if (!pendingDelete || mutatingCategoryRef.current) return;
    const { rule } = pendingDelete;
    try {
      const removed = await executeCategoryRemovalTransaction(
        [rule.id],
        () => useSettingsStore.getState().removeCustomCategory(rule.id)
      );
      if (removed) {
        setPendingDelete(null);
        onToast(t($ => $.settings.locations.categoryDeletedToast, { name: rule.name }), 'success');
      }
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error), 'error');
    }
  };

  const handleResetAllClick = () => {
    if (customCount > 0) {
      setResetDialogOpen(true);
      return;
    }
    settings.resetCategoryLocations();
    onToast(t($ => $.settings.locations.resetToast), 'success');
  };

  const customSummaryLabel = useMemo(() => {
    if (disabled) return t($ => $.settings.locations.disabled);
    if (customCount <= 0) {
      return t($ => $.settings.locations.categoryRulesSummary, { builtIn: builtInCount });
    }
    const params = { builtIn: builtInCount, custom: customCount };
    switch (localePluralVariant(i18n?.language, customCount)) {
      case 'one':
        return t($ => $.settings.locations.categoryRulesSummaryWithCustomOne, params);
      case 'few':
        return t($ => $.settings.locations.categoryRulesSummaryWithCustomFew, params);
      default:
        return t($ => $.settings.locations.categoryRulesSummaryWithCustom, params);
    }
  }, [builtInCount, customCount, disabled, i18n?.language, t]);

  const testMatch = useMemo(() => {
    const trimmed = testFilename.trim();
    if (!trimmed) return null;
    const matchedId = classifyFileCategory(trimmed, false, categories);
    const rule = categories.find(candidate => candidate.id === matchedId)
      ?? categories.find(candidate => candidate.id === 'Other');
    if (!rule) return null;
    const label = getCategoryDisplayName(rule.id, categories, t);
    const path = disabled
      ? baseFolder
      : rule.directoryOverride?.trim()
        || formatDerivedCategoryPath(baseFolder, rule.subfolder);
    return {
      rule,
      label,
      path,
      Icon: getCategoryIconComponent(rule.icon),
      color: getCategoryColorOption(rule.color),
    };
  }, [baseFolder, categories, disabled, t, testFilename]);

  const NewCategoryPreviewIcon = getCategoryIconComponent(newIcon);
  const newCategoryColorOpt = getCategoryColorOption(newColor);

  return (
    <div className="mac-settings-group">
      {/* Header */}
      <div className="mac-settings-row bg-item-hover/20">
        <div className="flex flex-col gap-0.5 min-w-0">
          <span className="text-[13px] font-semibold text-text-primary">
            {t($ => $.settings.locations.categoryRulesTitle)}
          </span>
          <span className="text-[11px] text-text-muted">
            {customSummaryLabel}
          </span>
        </div>
        <button
          type="button"
          onClick={() => (composerOpen ? setComposerOpen(false) : openComposer())}
          disabled={disabled}
          className="app-button inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-surface-overlay disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Plus size={13} aria-hidden="true" />
          <span>{t($ => $.settings.locations.newCategory)}</span>
        </button>
      </div>

      {/* Inline New Category Composer */}
      {composerOpen && !disabled && (
        <form
          onSubmit={handleCreateCategory}
          aria-labelledby={`${baseId}-create-heading`}
          className="category-composer"
          noValidate
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className={`category-rule-icon-badge ${newCategoryColorOpt.badgeClass}`}>
                <NewCategoryPreviewIcon size={14} aria-hidden="true" />
              </span>
              <h3 id={`${baseId}-create-heading`} className="text-[13px] font-semibold text-text-primary m-0">
                {t($ => $.settings.locations.createCategoryTitle)}
              </h3>
            </div>
            <button
              type="button"
              onClick={() => setComposerOpen(false)}
              aria-label={t($ => $.actions.cancel)}
              className="category-icon-btn"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>

          {/* Starter presets */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 text-[11px] text-text-muted me-1">
              <Sparkles size={11} aria-hidden="true" />
              {t($ => $.settings.locations.starterPresets)}:
            </span>
            {CATEGORY_PRESETS.map(preset => (
              <button
                key={preset.key}
                type="button"
                onClick={() => applyPreset(preset)}
                className="category-preset-pill"
              >
                {preset.name}
              </button>
            ))}
          </div>

          {/* Name field */}
          <div className="flex flex-col gap-1">
            <label htmlFor={`${baseId}-new-name`} className="text-[11.5px] font-medium text-text-secondary">
              {t($ => $.settings.locations.categoryName)} <span aria-hidden="true">*</span>
            </label>
            <input
              ref={composerNameRef}
              id={`${baseId}-new-name`}
              type="text"
              required
              maxLength={MAX_CATEGORY_NAME_CHARS}
              value={newName}
              aria-invalid={newNameError ? 'true' : 'false'}
              aria-describedby={newNameError ? `${baseId}-new-name-error` : undefined}
              placeholder={t($ => $.settings.locations.categoryNamePlaceholder)}
              onChange={event => {
                const value = event.target.value;
                setNewName(value);
                if (!newSubfolderEdited) {
                  setNewSubfolder(value.trim() ? sanitizeCategorySubfolderSuggestion(value) : '');
                }
              }}
              onBlur={() => setNewNameTouched(true)}
              className={`app-control w-full text-[12.5px] px-3 py-1.5 ${newNameError ? 'category-input-invalid' : ''}`}
            />
            {newNameError && (
              <p id={`${baseId}-new-name-error`} role="alert" className="category-inline-error">
                <AlertCircle size={12} aria-hidden="true" className="shrink-0" />
                <span>{newNameError}</span>
              </p>
            )}
          </div>

          {/* Icon & Color pickers */}
          <IconColorPicker
            icon={newIcon}
            color={newColor}
            onChangeIcon={setNewIcon}
            onChangeColor={setNewColor}
          />

          {/* Extensions tag input */}
          <ExtensionTagInput
            id={`${baseId}-new-extensions`}
            extensions={newExtensions}
            targetCategoryId={null}
            categories={categories}
            draftValue={newExtensionsDraft}
            onDraftChange={setNewExtensionsDraft}
            externalError={newExtensionsSubmitError}
            onClearExternalError={() => setNewExtensionsSubmitError(null)}
            resetKey={composerExtResetKey}
            inputRef={composerExtensionsRef}
            onChange={setNewExtensions}
          />

          {/* Destination folder */}
          <CategoryDestinationInput
            id={`${baseId}-new-destination`}
            base={baseFolder}
            subfolder={newSubfolder}
            defaultSubfolder={sanitizeCategorySubfolderSuggestion(normalizedNewName || 'Custom')}
            directoryOverride={newOverride}
            label={normalizedNewName || t($ => $.settings.locations.newCategory)}
            onChangeSubfolder={next => {
              setNewSubfolderEdited(true);
              setNewSubfolder(next);
            }}
            onChangeOverride={next => {
              const seq = nextOverrideRequestSeq('__composer__');
              if (!next) {
                pendingComposerOverrideRef.current = null;
                setNewOverride(undefined);
                return;
              }
              const promise = approveTypedOverridePath(next);
              pendingComposerOverrideRef.current = { seq, promise };
              void promise.then(approved => {
                if (pendingComposerOverrideRef.current?.seq === seq) {
                  pendingComposerOverrideRef.current = null;
                }
                if (overrideRequestSeqRef.current.get('__composer__') !== seq) return;
                if (approved) setNewOverride(approved);
              });
            }}
            onBrowse={async () => {
              const seq = nextOverrideRequestSeq('__composer__');
              pendingComposerOverrideRef.current = null;
              const selected = await onBrowseFolder(newOverride || baseFolder);
              if (overrideRequestSeqRef.current.get('__composer__') !== seq) return;
              if (selected) setNewOverride(selected);
            }}
          />

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setComposerOpen(false)}
              className="app-button px-3 py-1.5 text-xs text-text-secondary"
            >
              {t($ => $.actions.cancel)}
            </button>
            <button
              type="submit"
              className="app-button app-button-primary px-3.5 py-1.5 text-xs font-medium"
            >
              {t($ => $.settings.locations.createCategory)}
            </button>
          </div>
        </form>
      )}

      {/* Expandable Category Rules List */}
      <div
        className={`flex flex-col divide-y divide-border-color/40 ${disabled ? 'opacity-50' : ''}`}
        aria-disabled={disabled}
      >
        {categories.map(rule => {
          const label = getCategoryDisplayName(rule.id, categories, t);
          const Icon = getCategoryIconComponent(rule.icon);
          const colorOpt = getCategoryColorOption(rule.color);
          const isOther = rule.id === 'Other';
          const isModified = rule.isBuiltIn && isBuiltInCategoryModified(rule, categories);
          const destinationPreview = rule.directoryOverride?.trim()
            || formatDerivedCategoryPath(baseFolder, rule.subfolder);
          const visibleExtensions = rule.extensions.slice(0, 5);
          const extraExtensionsCount = Math.max(0, rule.extensions.length - visibleExtensions.length);
          const defaultSub = rule.isBuiltIn
            ? (DEFAULT_CATEGORY_SUBFOLDERS[rule.id] ?? rule.id)
            : sanitizeCategorySubfolderSuggestion(rule.name);
          const renameValue = Object.prototype.hasOwnProperty.call(renameDrafts, rule.id)
            ? renameDrafts[rule.id]
            : rule.name;

          return (
            <details key={rule.id} className="category-rule-item">
              <summary className="category-rule-summary">
                <ChevronDown
                  size={14}
                  aria-hidden="true"
                  className="category-rule-chevron"
                />
                <span className={`category-rule-icon-badge ${colorOpt.badgeClass}`} aria-hidden="true">
                  <Icon size={14} />
                </span>
                <div className="flex flex-col gap-1 min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[13px] font-medium text-text-primary truncate">
                      {label}
                    </span>
                    {!rule.isBuiltIn && (
                      <span className="category-meta-pill category-meta-pill--custom">
                        {t($ => $.settings.locations.customBadge)}
                      </span>
                    )}
                    {isOther && (
                      <span className="category-meta-pill">
                        {t($ => $.settings.locations.catchAllBadge)}
                      </span>
                    )}
                    {isModified && (
                      <span className="category-meta-pill category-meta-pill--modified">
                        {t($ => $.settings.locations.modifiedBadge)}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1 flex-wrap">
                    {isOther ? (
                      <span className="text-[11px] text-text-muted">
                        {t($ => $.settings.locations.catchAllDescription)}
                      </span>
                    ) : visibleExtensions.length > 0 ? (
                      <>
                        {visibleExtensions.map(ext => (
                          <span key={ext} className="category-ext-preview-chip" dir="ltr">.{ext}</span>
                        ))}
                        {extraExtensionsCount > 0 && (
                          <span className="category-ext-preview-more" dir="ltr">+{extraExtensionsCount}</span>
                        )}
                      </>
                    ) : (
                      <span className="text-[11px] text-text-muted italic">
                        {t($ => $.settings.locations.noExtensionsAssigned)}
                      </span>
                    )}
                  </div>
                </div>
                <span
                  className="category-dest-preview"
                  title={destinationPreview}
                  dir="ltr"
                >
                  {rule.directoryOverride && (
                    <FolderOpen size={11} aria-hidden="true" className="shrink-0 text-accent-text" />
                  )}
                  <span className="truncate">{destinationPreview}</span>
                </span>
              </summary>

              <div className="category-rule-body">
                {/* Custom category name + icon/color editing */}
                {!rule.isBuiltIn && (
                  <>
                    <div className="flex flex-col gap-1">
                      <label
                        htmlFor={`${baseId}-rename-${rule.id}`}
                        className="text-[11.5px] font-medium text-text-secondary"
                      >
                        {t($ => $.settings.locations.categoryName)}
                      </label>
                      <input
                        id={`${baseId}-rename-${rule.id}`}
                        type="text"
                        maxLength={MAX_CATEGORY_NAME_CHARS}
                        disabled={disabled}
                        value={renameValue}
                        onFocus={() => {
                          skipRenameBlurIdsRef.current.delete(rule.id);
                        }}
                        onChange={event =>
                          setRenameDrafts(prev => ({ ...prev, [rule.id]: event.target.value }))
                        }
                        onBlur={event => {
                          if (skipRenameBlurIdsRef.current.delete(rule.id)) {
                            return;
                          }
                          const normalized = normalizeCategoryName(event.currentTarget.value);
                          if (normalized && normalized !== rule.name) {
                            const duplicate = categories.some(
                              other =>
                                other.id !== rule.id
                                && getCategoryDisplayName(other.id, categories, t).trim().toLowerCase()
                                  === normalized.toLowerCase()
                            );
                            if (duplicate) {
                              onToast(t($ => $.settings.locations.categoryNameDuplicate), 'warning');
                            } else {
                              settings.updateCategory(rule.id, { name: normalized });
                            }
                          }
                          setRenameDrafts(prev => {
                            const next = { ...prev };
                            delete next[rule.id];
                            return next;
                          });
                        }}
                        onKeyDown={event => {
                          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            event.currentTarget.blur();
                          } else if (event.key === 'Escape') {
                            event.preventDefault();
                            skipRenameBlurIdsRef.current.add(rule.id);
                            setRenameDrafts(prev => {
                              const next = { ...prev };
                              delete next[rule.id];
                              return next;
                            });
                            event.currentTarget.blur();
                          }
                        }}
                        className="app-control max-w-[280px] text-[12px] px-3 py-1.5"
                      />
                    </div>
                    <IconColorPicker
                      icon={rule.icon as CategoryIconId}
                      color={rule.color as CategoryColorId}
                      disabled={disabled}
                      onChangeIcon={icon => settings.updateCategory(rule.id, { icon })}
                      onChangeColor={color => settings.updateCategory(rule.id, { color })}
                    />
                  </>
                )}

                {/* Destination folder editor */}
                <CategoryDestinationInput
                  id={`${baseId}-dest-${rule.id}`}
                  base={baseFolder}
                  subfolder={rule.subfolder}
                  defaultSubfolder={defaultSub}
                  directoryOverride={rule.directoryOverride}
                  label={label}
                  disabled={disabled}
                  onChangeSubfolder={nextSub => settings.updateCategory(rule.id, { subfolder: nextSub })}
                  onChangeOverride={nextOverride => {
                    const seq = nextOverrideRequestSeq(rule.id);
                    const prevOverride = rule.directoryOverride?.trim();
                    const preservePreviousOverride = () => {
                      if (
                        prevOverride
                        && prevOverride !== nextOverride?.trim()
                        && useDownloadStore.getState().downloads.some(d => d.category === rule.id)
                      ) {
                        void useSettingsStore.getState().approveDownloadRoot(prevOverride).catch(() => undefined);
                      }
                    };
                    if (!nextOverride) {
                      preservePreviousOverride();
                      settings.updateCategory(rule.id, { directoryOverride: null });
                      return;
                    }
                    void approveTypedOverridePath(nextOverride).then(approved => {
                      if (overrideRequestSeqRef.current.get(rule.id) !== seq) return;
                      if (!approved) return;
                      const currentSettings = useSettingsStore.getState();
                      if (!currentSettings.downloadCategories.some(item => item.id === rule.id)) return;
                      preservePreviousOverride();
                      currentSettings.updateCategory(rule.id, { directoryOverride: approved });
                    });
                  }}
                  onBrowse={async () => {
                    const seq = nextOverrideRequestSeq(rule.id);
                    const prevOverride = rule.directoryOverride?.trim();
                    const selected = await onBrowseFolder(rule.directoryOverride || baseFolder);
                    if (overrideRequestSeqRef.current.get(rule.id) !== seq) return;
                    if (!selected) return;
                    const currentSettings = useSettingsStore.getState();
                    if (!currentSettings.downloadCategories.some(item => item.id === rule.id)) return;
                    if (
                      prevOverride
                      && prevOverride !== selected.trim()
                      && useDownloadStore.getState().downloads.some(d => d.category === rule.id)
                    ) {
                      void currentSettings.approveDownloadRoot(prevOverride).catch(() => undefined);
                    }
                    currentSettings.updateCategory(rule.id, { directoryOverride: selected });
                  }}
                />

                {/* File extensions editor (hidden for catch-all Other) */}
                {!isOther && (
                  <div className="flex flex-col gap-1.5">
                    <ExtensionTagInput
                      id={`${baseId}-ext-${rule.id}`}
                      extensions={rule.extensions}
                      targetCategoryId={rule.id}
                      categories={categories}
                      disabled={disabled}
                      resetKey={rowExtResetKeys[rule.id] ?? 0}
                      onChange={nextExtensions =>
                        settings.updateCategory(rule.id, { extensions: nextExtensions })
                      }
                      onCommitConflicts={conflicts => {
                        for (const conflict of conflicts) {
                          onToast(
                            t($ => $.settings.locations.extensionMovedToast, {
                              extensions: isolateLtr(conflict.extensions.join(', ')),
                              owner: conflict.ownerName,
                              target: label,
                            }),
                            'info'
                          );
                        }
                      }}
                    />
                    {rule.id === 'Torrents' && (
                      <p className="text-[11px] text-text-muted m-0">
                        {t($ => $.settings.locations.torrentsAlwaysMatchedNote)}
                      </p>
                    )}
                  </div>
                )}

                {/* Row footer actions */}
                {(isModified || !rule.isBuiltIn) && (
                  <div className="flex justify-end gap-2 pt-1 border-t border-border-color/40">
                    {isModified && (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => {
                          const prevOverride = rule.directoryOverride?.trim();
                          if (
                            prevOverride
                            && useDownloadStore.getState().downloads.some(d => d.category === rule.id)
                          ) {
                            void useSettingsStore.getState().approveDownloadRoot(prevOverride).catch(() => undefined);
                          }
                          settings.resetBuiltInCategory(rule.id);
                          setRowExtResetKeys(prev => ({ ...prev, [rule.id]: (prev[rule.id] ?? 0) + 1 }));
                          onToast(
                            t($ => $.settings.locations.categoryResetToast, { name: label }),
                            'success'
                          );
                        }}
                        className="app-button inline-flex items-center gap-1.5 px-2.5 py-1 text-[11.5px] text-text-secondary hover:text-text-primary disabled:opacity-50"
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        <span>{t($ => $.settings.locations.resetCategory)}</span>
                      </button>
                    )}
                    {!rule.isBuiltIn && (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => handleDeleteCustomCategory(rule)}
                        className="app-button inline-flex items-center gap-1.5 px-2.5 py-1 text-[11.5px] text-red-600 dark:text-red-400 hover:bg-red-500/10 hover:border-red-500/30 disabled:opacity-50"
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        <span>{t($ => $.settings.locations.deleteCategory)}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            </details>
          );
        })}
      </div>

      {/* Footer: live filename rule tester + Reset Defaults */}
      <div className="mac-settings-row flex-wrap gap-3 bg-item-hover/10">
        <div className="flex flex-col gap-1 flex-1 min-w-[220px]">
          <div className="flex items-center gap-2">
            <label htmlFor={`${baseId}-test-filename`} className="visually-hidden">
              {t($ => $.settings.locations.testFilenameLabel)}
            </label>
            <input
              id={`${baseId}-test-filename`}
              type="text"
              dir={testFilename ? 'ltr' : 'auto'}
              value={testFilename}
              onChange={event => setTestFilename(event.target.value)}
              placeholder={t($ => $.settings.locations.testFilenamePlaceholder)}
              className="app-control flex-1 max-w-[300px] text-[11.5px] px-2.5 py-1"
            />
            {testMatch && (
              <div className="inline-flex items-center gap-1.5 text-[11.5px] text-text-secondary min-w-0" role="status">
                <span className={`category-rule-icon-badge category-rule-icon-badge--sm ${testMatch.color.badgeClass}`}>
                  <testMatch.Icon size={11} aria-hidden="true" />
                </span>
                <span className="font-medium text-text-primary shrink-0">{testMatch.label}</span>
                <span className="text-text-muted shrink-0" aria-hidden="true">·</span>
                <span className="text-text-muted truncate" dir="ltr" title={testMatch.path}>
                  {testMatch.path}
                </span>
              </div>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={handleResetAllClick}
          disabled={disabled}
          className="app-control hover:bg-item-hover text-text-secondary px-4 py-1 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent shrink-0"
        >
          {t($ => $.settings.locations.resetDefaults)}
        </button>
      </div>

      {/* Delete custom category confirmation dialog */}
      <dialog
        ref={deleteDialogRef}
        className="category-confirm-dialog"
        aria-labelledby={`${baseId}-delete-title`}
        onClick={event => {
          if (event.target === event.currentTarget && !isMutatingCategory) {
            setPendingDelete(null);
          }
        }}
        onCancel={event => {
          event.preventDefault();
          if (!isMutatingCategory) setPendingDelete(null);
        }}
      >
        {pendingDelete && (
          <div className="category-confirm-dialog-content flex flex-col gap-3">
            <h2 id={`${baseId}-delete-title`} className="text-[14px] font-semibold text-text-primary m-0">
              {t($ => $.settings.locations.deleteCategoryConfirmTitle, {
                name: pendingDelete.rule.name,
              })}
            </h2>
            <p className="text-[12.5px] leading-relaxed text-text-secondary m-0">
              {t($ => $.settings.locations.deleteCategoryConfirmBody, {
                count: downloadCountByCategory.get(pendingDelete.rule.id) ?? pendingDelete.downloadCount,
              })}
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={isMutatingCategory}
                onClick={() => setPendingDelete(null)}
                className="app-button px-3 py-1.5 text-xs text-text-secondary disabled:opacity-50"
              >
                {t($ => $.actions.cancel)}
              </button>
              <button
                type="button"
                disabled={isMutatingCategory}
                onClick={() => { void confirmDeleteCustomCategory(); }}
                className="app-button px-3 py-1.5 text-xs font-medium text-red-600 dark:text-red-400 border-red-500/40 bg-red-500/12 hover:bg-red-500/20 disabled:opacity-50"
              >
                {t($ => $.settings.locations.deleteCategory)}
              </button>
            </div>
          </div>
        )}
      </dialog>

      {/* Reset defaults confirmation dialog when custom categories exist */}
      <dialog
        ref={resetDialogRef}
        className="category-confirm-dialog"
        aria-labelledby={`${baseId}-reset-title`}
        onClick={event => {
          if (event.target === event.currentTarget && !isMutatingCategory) {
            setResetDialogOpen(false);
          }
        }}
        onCancel={event => {
          event.preventDefault();
          if (!isMutatingCategory) setResetDialogOpen(false);
        }}
      >
        {resetDialogOpen && (
          <div className="category-confirm-dialog-content flex flex-col gap-3">
            <h2 id={`${baseId}-reset-title`} className="text-[14px] font-semibold text-text-primary m-0">
              {t($ => $.settings.locations.resetDialogTitle)}
            </h2>
            <p className="text-[12.5px] leading-relaxed text-text-secondary m-0">
              {t($ => $.settings.locations.resetDialogDescription)}
            </p>
            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={isMutatingCategory}
                onClick={() => setResetDialogOpen(false)}
                className="app-button px-3 py-1.5 text-xs text-text-secondary disabled:opacity-50"
              >
                {t($ => $.actions.cancel)}
              </button>
              <button
                type="button"
                disabled={isMutatingCategory}
                onClick={() => {
                  settings.resetCategoryLocations({ keepCustomCategories: true });
                  setResetDialogOpen(false);
                  onToast(t($ => $.settings.locations.resetBuiltInsToast), 'success');
                }}
                className="app-button px-3 py-1.5 text-xs font-medium text-text-primary disabled:opacity-50"
              >
                {t($ => $.settings.locations.resetBuiltInsOnly)}
              </button>
              <button
                type="button"
                disabled={isMutatingCategory}
                onClick={async () => {
                  const customIds = useSettingsStore
                    .getState()
                    .downloadCategories.filter(rule => !rule.isBuiltIn)
                    .map(rule => rule.id);
                  try {
                    const ok = await executeCategoryRemovalTransaction(
                      customIds,
                      () => {
                        useSettingsStore.getState().resetCategoryLocations({ keepCustomCategories: false });
                        return true;
                      }
                    );
                    if (ok) {
                      setResetDialogOpen(false);
                      onToast(t($ => $.settings.locations.resetToast), 'success');
                    }
                  } catch (error) {
                    onToast(error instanceof Error ? error.message : String(error), 'error');
                  }
                }}
                className="app-button px-3 py-1.5 text-xs font-medium text-red-600 dark:text-red-400 border-red-500/40 bg-red-500/12 hover:bg-red-500/20 disabled:opacity-50"
              >
                {t($ => $.settings.locations.resetAllCategories)}
              </button>
            </div>
          </div>
        )}
      </dialog>
    </div>
  );
};
