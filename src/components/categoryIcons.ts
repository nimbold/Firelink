import {
  Archive,
  BookOpen,
  Box,
  Code2,
  Cpu,
  Database,
  FileCode2,
  FileQuestion,
  FileText,
  Film,
  Folder,
  Gamepad2,
  Globe,
  Image as ImageIcon,
  Magnet,
  Music,
  Palette,
  Sparkles,
  Terminal,
  Type,
  type LucideIcon,
} from 'lucide-react';
import type { DownloadCategoryRule } from '../bindings/DownloadCategoryRule';
import {
  DEFAULT_DOWNLOAD_CATEGORIES,
  getCategoryColorOption,
  getCategoryRule,
  type CategoryColorOption,
  type CategoryIconId,
} from '../utils/downloadCategories';

export interface CategoryIconOption {
  id: CategoryIconId;
  icon: LucideIcon;
  label: string;
}

export const CATEGORY_ICON_OPTIONS: readonly CategoryIconOption[] = [
  { id: 'folder', icon: Folder, label: 'Folder' },
  { id: 'book-open', icon: BookOpen, label: 'Book' },
  { id: 'file-text', icon: FileText, label: 'Document' },
  { id: 'code', icon: Code2, label: 'Code' },
  { id: 'file-code', icon: FileCode2, label: 'Script' },
  { id: 'type', icon: Type, label: 'Typography' },
  { id: 'palette', icon: Palette, label: 'Design' },
  { id: 'image', icon: ImageIcon, label: 'Image' },
  { id: 'music', icon: Music, label: 'Music' },
  { id: 'film', icon: Film, label: 'Video' },
  { id: 'archive', icon: Archive, label: 'Archive' },
  { id: 'box', icon: Box, label: 'Package' },
  { id: 'magnet', icon: Magnet, label: 'Torrent' },
  { id: 'database', icon: Database, label: 'Database' },
  { id: 'terminal', icon: Terminal, label: 'Terminal' },
  { id: 'globe', icon: Globe, label: 'Web' },
  { id: 'gamepad', icon: Gamepad2, label: 'Games' },
  { id: 'cpu', icon: Cpu, label: 'Hardware' },
  { id: 'sparkles', icon: Sparkles, label: 'Custom' },
  { id: 'file-question', icon: FileQuestion, label: 'Other' },
] as const;

const CATEGORY_ICON_MAP = new Map<string, LucideIcon>(
  CATEGORY_ICON_OPTIONS.map(option => [option.id, option.icon])
);

export const getCategoryIconComponent = (iconId?: string): LucideIcon =>
  (iconId && CATEGORY_ICON_MAP.get(iconId)) || Folder;

export const getCategoryVisual = (
  categoryId: string,
  categories: readonly DownloadCategoryRule[] = DEFAULT_DOWNLOAD_CATEGORIES
): { icon: LucideIcon; color: CategoryColorOption; rule: DownloadCategoryRule | undefined } => {
  const rule = getCategoryRule(categoryId, categories);
  return {
    icon: getCategoryIconComponent(rule?.icon ?? 'file-question'),
    color: getCategoryColorOption(rule?.color ?? 'slate'),
    rule,
  };
};
