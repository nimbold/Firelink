import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SettingsTab } from '../../store/useSettingsStore';

interface SettingsSearchEntry {
  tab: SettingsTab;
  label: string;
  keywords: string;
}

interface SettingsSearchBarProps {
  tabLabels: Record<SettingsTab, string>;
  onSelectTab: (tab: SettingsTab) => void;
}

export const SettingsSearchBar: React.FC<SettingsSearchBarProps> = ({
  tabLabels,
  onSelectTab,
}) => {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  const entries = useMemo<SettingsSearchEntry[]>(() => [
    { tab: 'downloads', label: t($ => $.settings.downloads.defaultConnections), keywords: 'connections segments split aria2' },
    { tab: 'downloads', label: t($ => $.settings.downloads.automaticRetries), keywords: 'retries backoff timeout' },
    { tab: 'downloads', label: t($ => $.settings.downloads.adaptiveMirrorSelection), keywords: 'mirror adaptive fastest' },
    { tab: 'downloads', label: t($ => $.settings.downloads.autoStartDownloads), keywords: 'auto start browser capture' },
    { tab: 'downloads', label: t($ => $.settings.downloads.clipboardLinks), keywords: 'clipboard paste monitor' },
    { tab: 'downloads', label: t($ => $.settings.downloads.mediaDefaultsTitle), keywords: 'media video audio subtitles sponsorblock chapters thumbnail quality mp4 mkv' },
    { tab: 'lookandfeel', label: t($ => $.settings.lookAndFeel.appTheme), keywords: 'theme dark light dracula nord appearance' },
    { tab: 'lookandfeel', label: t($ => $.settings.lookAndFeel.display), keywords: 'font size density compact relaxed' },
    { tab: 'lookandfeel', label: t($ => $.settings.lookAndFeel.languageAndRegion), keywords: 'language locale calendar persian hebrew rtl' },
    { tab: 'lookandfeel', label: t($ => $.settings.lookAndFeel.osIntegration), keywords: 'tray dock menu bar login autostart' },
    { tab: 'network', label: t($ => $.settings.network.proxy), keywords: 'proxy socks5 http bypass no_proxy test' },
    { tab: 'network', label: t($ => $.settings.network.identity), keywords: 'user agent ua browser' },
    { tab: 'network', label: t($ => $.settings.network.torrentPeerDiscovery), keywords: 'torrent dht pex lpd ipv6' },
    { tab: 'network', label: t($ => $.settings.network.torrentNetwork), keywords: 'torrent port listen bind external ip' },
    { tab: 'network', label: t($ => $.settings.network.torrentResourceLimits), keywords: 'torrent seed upload cache disk open files' },
    { tab: 'locations', label: t($ => $.settings.tabs.locations), keywords: 'folder directory save path categories subfolders' },
    { tab: 'sitelogins', label: t($ => $.settings.siteLogins.title), keywords: 'login credentials password auth keychain' },
    { tab: 'power', label: t($ => $.settings.tabs.power), keywords: 'sleep display wake shutdown power' },
    { tab: 'engine', label: t($ => $.settings.engine.title), keywords: 'aria2 yt-dlp ffmpeg quickjs cookies usenet nzbget' },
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
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    return () => window.removeEventListener('mousedown', handlePointerDown);
  }, [open]);

  const selectEntry = (tab: SettingsTab) => {
    onSelectTab(tab);
    setQuery('');
    setOpen(false);
  };

  const isExpanded = open && Boolean(trimmed);
  const activeOptionId = isExpanded && matches[activeIndex]
    ? `${listboxId}-option-${activeIndex}`
    : undefined;

  return (
    <div
      ref={containerRef}
      className="relative mb-4 max-w-[360px]"
      onBlur={event => {
        if (!containerRef.current?.contains(event.relatedTarget as Node | null)) {
          setOpen(false);
        }
      }}
    >
      <div className="relative flex items-center">
        <Search size={13} className="pointer-events-none absolute start-2.5 text-text-muted" aria-hidden="true" />
        <input
          type="text"
          role="combobox"
          value={query}
          onFocus={() => setOpen(true)}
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
              if (chosen) selectEntry(chosen.tab);
            }
          }}
          placeholder={t($ => $.settings.search.placeholder)}
          aria-label={t($ => $.settings.search.placeholder)}
          aria-autocomplete="list"
          aria-expanded={isExpanded}
          aria-controls={isExpanded ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          className="app-control w-full ps-8 pe-7 py-1.5 text-[12px]"
        />
        {query && (
          <button
            type="button"
            onClick={() => {
              setQuery('');
              setOpen(false);
            }}
            aria-label={t($ => $.downloadTable.clearSearch)}
            className="absolute end-1.5 rounded p-0.5 text-text-muted hover:bg-item-hover hover:text-text-primary"
          >
            <X size={12} aria-hidden="true" />
          </button>
        )}
      </div>

      {isExpanded && (
        <div
          id={listboxId}
          role="listbox"
          className="absolute start-0 end-0 top-full z-40 mt-1 max-h-64 overflow-y-auto rounded-lg border border-border-modal bg-modal-bg p-1 shadow-xl"
        >
          {matches.length === 0 ? (
            <div className="px-2.5 py-2 text-[11px] text-text-muted">
              {t($ => $.settings.search.noMatches)}
            </div>
          ) : (
            matches.map((match, idx) => (
              <button
                key={`${match.tab}-${idx}`}
                id={`${listboxId}-option-${idx}`}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => selectEntry(match.tab)}
                className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-start text-[12px] text-text-primary ${
                  idx === activeIndex ? 'bg-item-hover' : 'hover:bg-item-hover'
                }`}
              >
                <span className="truncate">{match.label}</span>
                <span className="shrink-0 rounded bg-item-hover px-1.5 py-0.5 text-[10px] text-text-muted">
                  {tabLabels[match.tab]}
                </span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
};
