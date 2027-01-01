import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ChevronRight,
  Download,
  Folder,
  Globe,
  Info,
  Key,
  Moon,
  Palette,
  Puzzle,
  Search,
  Terminal,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SettingsTab } from '../../store/useSettingsStore';
import type { NetworkSettingsSection } from '../SettingsView';

interface SettingsSearchEntry {
  tab: SettingsTab;
  label: string;
  keywords: string;
  networkSection?: NetworkSettingsSection;
  sectionId?: string;
}

interface SettingsSearchBarProps {
  tabLabels: Record<SettingsTab, string>;
  onSelectTab: (tab: SettingsTab, options?: { networkSection?: NetworkSettingsSection; sectionId?: string }) => void;
}

const TAB_ICONS: Record<SettingsTab, LucideIcon> = {
  downloads: Download,
  lookandfeel: Palette,
  network: Globe,
  locations: Folder,
  sitelogins: Key,
  power: Moon,
  engine: Terminal,
  integrations: Puzzle,
  about: Info,
};

export const SettingsSearchBar: React.FC<SettingsSearchBarProps> = ({
  tabLabels,
  onSelectTab,
}) => {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();
  const isMac = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac');

  const entries = useMemo<SettingsSearchEntry[]>(() => [
    { tab: 'downloads', label: t($ => $.settings.downloads.defaultConnections), keywords: 'connections segments split aria2 parallel concurrent speed' },
    { tab: 'downloads', label: t($ => $.settings.downloads.automaticRetries), keywords: 'retries backoff timeout not found' },
    { tab: 'downloads', label: t($ => $.settings.downloads.adaptiveMirrorSelection), keywords: 'mirror adaptive fastest' },
    { tab: 'downloads', label: t($ => $.settings.downloads.autoStartDownloads), keywords: 'auto start browser capture notification chime sound' },
    { tab: 'downloads', label: t($ => $.settings.downloads.clipboardLinks), keywords: 'clipboard paste monitor' },
    { tab: 'downloads', label: t($ => $.settings.downloads.mediaDefaultsTitle), keywords: 'media video audio subtitles sponsorblock chapters thumbnail quality mp4 mkv webm', sectionId: 'settings-section-media-defaults' },
    { tab: 'lookandfeel', label: t($ => $.settings.lookAndFeel.appTheme), keywords: 'theme dark light dracula nord appearance' },
    { tab: 'lookandfeel', label: t($ => $.settings.lookAndFeel.display), keywords: 'font size density compact relaxed sidebar window controls layout' },
    { tab: 'lookandfeel', label: t($ => $.settings.lookAndFeel.languageAndRegion), keywords: 'language locale calendar persian hebrew rtl' },
    {
      tab: 'lookandfeel',
      label: t($ => $.settings.lookAndFeel.osIntegration),
      keywords: [
        'tray dock menu bar visibility dock only menu bar only login autostart',
        t($ => $.settings.lookAndFeel.macosVisibility),
        t($ => $.settings.lookAndFeel.macosVisibilityBoth),
        t($ => $.settings.lookAndFeel.macosVisibilityDockOnly),
        t($ => $.settings.lookAndFeel.macosVisibilityMenuBarOnly),
        t($ => $.settings.lookAndFeel.startAtLogin),
        t($ => $.settings.lookAndFeel.dockBadge),
      ].join(' '),
      sectionId: 'settings-section-os-integration',
    },
    { tab: 'network', networkSection: 'general', label: t($ => $.settings.network.proxy), keywords: 'proxy socks5 http bypass no_proxy test' },
    { tab: 'network', networkSection: 'general', label: t($ => $.settings.network.identity), keywords: 'user agent ua browser', sectionId: 'network-settings-group-general-identity' },
    { tab: 'network', networkSection: 'discovery', label: t($ => $.settings.network.torrentPeerDiscovery), keywords: 'torrent dht pex lpd ipv6' },
    { tab: 'network', networkSection: 'connection', label: t($ => $.settings.network.torrentNetwork), keywords: 'torrent port listen bind external ip' },
    { tab: 'network', networkSection: 'limits', label: t($ => $.settings.network.torrentResourceLimits), keywords: 'torrent seed upload cache disk open files' },
    { tab: 'network', networkSection: 'advanced', label: t($ => $.settings.network.torrentAdvanced), keywords: 'torrent dht timeout advanced' },
    { tab: 'locations', label: t($ => $.settings.tabs.locations), keywords: 'folder directory save path base download ask where' },
    {
      tab: 'locations',
      label: t($ => $.settings.locations.categoryRulesTitle),
      keywords: [
        'categories custom categories extensions file rules subfolders destination',
        t($ => $.settings.locations.newCategory),
        t($ => $.settings.locations.categoryExtensions),
        t($ => $.settings.locations.automaticCategorySubfolders),
      ].join(' '),
      sectionId: 'settings-section-category-rules',
    },
    { tab: 'sitelogins', label: t($ => $.settings.siteLogins.title), keywords: 'login credentials password auth keychain' },
    { tab: 'power', label: t($ => $.settings.tabs.power), keywords: 'sleep display wake shutdown power' },
    { tab: 'engine', label: t($ => $.settings.engine.title), keywords: 'aria2 yt-dlp ffmpeg quickjs cookies usenet nzb nzbget' },
    { tab: 'integrations', label: t($ => $.settings.integrations.title), keywords: 'browser extension companion pairing token firefox edge chrome safari' },
    { tab: 'about', label: t($ => $.settings.tabs.about), keywords: 'version update license github donate' },
  ], [t]);

  const trimmed = query.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!trimmed) return [];
    const terms = trimmed.split(/\s+/).filter(Boolean);
    return entries
      .filter(entry => {
        const haystack = `${entry.label} ${tabLabels[entry.tab]} ${entry.keywords}`.toLowerCase();
        return terms.every(term => haystack.includes(term));
      })
      .slice(0, 8);
  }, [entries, tabLabels, trimmed]);

  useEffect(() => {
    setActiveIndex(0);
  }, [trimmed]);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if ((event.key === 'f' || event.key === 'F') && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
        if (document.querySelector('.app-modal-backdrop, .app-modal, dialog[open], [role="dialog"][aria-modal="true"]')) return;
        event.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, []);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    return () => window.removeEventListener('pointerdown', handlePointerDown);
  }, [open]);

  const selectEntry = (entry: SettingsSearchEntry) => {
    onSelectTab(entry.tab, {
      networkSection: entry.networkSection,
      sectionId: entry.sectionId,
    });
    setQuery('');
    setOpen(false);
    inputRef.current?.blur();
  };

  const isExpanded = open && Boolean(trimmed);
  const activeOptionId = isExpanded && matches[activeIndex]
    ? `${listboxId}-option-${activeIndex}`
    : undefined;

  return (
    <div
      ref={containerRef}
      className="relative w-full sm:w-[272px] shrink-0"
      onBlur={event => {
        if (!containerRef.current?.contains(event.relatedTarget as Node | null)) {
          setOpen(false);
          setFocused(false);
        }
      }}
    >
      <div className="settings-search-box">
        <Search size={13} className="shrink-0 text-text-muted pointer-events-none" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          value={query}
          onFocus={() => {
            setFocused(true);
            setOpen(true);
          }}
          onChange={event => {
            setQuery(event.target.value);
            setOpen(true);
          }}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              if (open && trimmed) {
                event.preventDefault();
                event.stopPropagation();
                setOpen(false);
              } else if (query) {
                event.preventDefault();
                event.stopPropagation();
                setQuery('');
              } else {
                event.currentTarget.blur();
              }
            } else if (event.key === 'ArrowDown' && matches.length > 0) {
              event.preventDefault();
              setOpen(true);
              setActiveIndex(current => (current + 1) % matches.length);
            } else if (event.key === 'ArrowUp' && matches.length > 0) {
              event.preventDefault();
              setOpen(true);
              setActiveIndex(current => (current - 1 + matches.length) % matches.length);
            } else if (event.key === 'Enter' && open && matches.length > 0) {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              const chosen = matches[activeIndex] ?? matches[0];
              if (chosen) selectEntry(chosen);
            }
          }}
          placeholder={t($ => $.settings.search.placeholder)}
          aria-label={t($ => $.settings.search.placeholder)}
          aria-autocomplete="list"
          aria-expanded={isExpanded}
          aria-controls={isExpanded ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          className="flex-1 min-w-0 bg-transparent border-0 outline-none text-[12px] text-text-primary placeholder:text-text-muted"
        />
        {query ? (
          <button
            type="button"
            onClick={() => {
              setQuery('');
              setOpen(false);
              inputRef.current?.focus();
            }}
            aria-label={t($ => $.downloadTable.clearSearch)}
            className="downloads-search-clear"
          >
            <X size={12} aria-hidden="true" />
          </button>
        ) : !focused ? (
          <kbd className="settings-search-kbd" aria-hidden="true">
            {isMac ? '⌘F' : 'Ctrl+F'}
          </kbd>
        ) : null}
      </div>

      {isExpanded && (
        <div
          id={listboxId}
          role="listbox"
          className="app-popover app-popover--from-top absolute start-0 end-0 sm:start-auto sm:min-w-[320px] top-full z-40 mt-1.5 max-h-72 overflow-y-auto overscroll-contain p-1.5"
        >
          {matches.length === 0 ? (
            <div className="px-3 py-2.5 text-[11.5px] text-text-muted text-center">
              {t($ => $.settings.search.noMatches)}
            </div>
          ) : (
            matches.map((match, idx) => {
              const Icon = TAB_ICONS[match.tab];
              const isSelected = idx === activeIndex;
              return (
                <button
                  key={`${match.tab}-${match.networkSection ?? ''}-${idx}`}
                  id={`${listboxId}-option-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onMouseDown={event => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => selectEntry(match)}
                  className={`flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-start text-[12px] transition-colors ${
                    isSelected
                      ? 'bg-accent/14 text-text-primary'
                      : 'text-text-primary hover:bg-item-hover'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Icon
                      size={13}
                      className={`shrink-0 ${isSelected ? 'text-accent-text' : 'text-text-muted'}`}
                      aria-hidden="true"
                    />
                    <span className="truncate font-medium">{match.label}</span>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-item-hover px-1.5 py-0.5 text-[10px] font-medium text-text-muted">
                    <span>{tabLabels[match.tab]}</span>
                    <ChevronRight size={10} className="rtl:rotate-180" aria-hidden="true" />
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
};
