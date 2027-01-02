import React, { useId, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Captions,
  Headphones,
  Sparkles,
  Radio,
  SlidersHorizontal,
  KeyRound,
  Eye,
  EyeOff,
  Scissors,
  Layers,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { MediaAudioTrack } from '../bindings/MediaAudioTrack';
import type { MediaDashPeriod } from '../bindings/MediaDashPeriod';
import type { MediaDecryptionConfig } from '../bindings/MediaDecryptionConfig';
import type { MediaPostProcessOptions } from '../bindings/MediaPostProcessOptions';
import type { MediaSubtitleFormat } from '../bindings/MediaSubtitleFormat';
import type { MediaSubtitleMode } from '../bindings/MediaSubtitleMode';
import type { MediaSubtitleTrack } from '../bindings/MediaSubtitleTrack';
import type { SponsorBlockMode } from '../bindings/SponsorBlockMode';

interface MediaOptionsPanelProps {
  options: MediaPostProcessOptions;
  subtitles?: MediaSubtitleTrack[];
  audioTracks?: MediaAudioTrack[];
  dashPeriods?: MediaDashPeriod[];
  isAudioOnly: boolean;
  isLive?: boolean;
  liveStatus?: string;
  hasEncryptedFormats?: boolean;
  streamProtocol?: string;
  decryptionConfig?: MediaDecryptionConfig;
  onChange: (next: MediaPostProcessOptions) => void;
  onDecryptionChange?: (next: MediaDecryptionConfig | undefined) => void;
}

const DEFAULT_OPTIONS: MediaPostProcessOptions = {
  subtitleMode: 'none',
  subtitleFormat: 'srt',
  subtitleLangs: [],
  includeAutoSubtitles: false,
  audioFormatId: undefined,
  audioFormatIds: [],
  embedMetadata: false,
  embedThumbnail: false,
  embedChapters: false,
  sponsorBlock: 'off',
  timeRangeStart: undefined,
  timeRangeEnd: undefined,
  liveFromStart: false,
  liveRecordLimitSecs: undefined,
  waitForVideo: false,
  hlsUseMpegts: false,
  strictSegments: false,
  appendUrlParams: false,
  hlsSplitDiscontinuity: false,
  adKeywords: [],
  selectedDashPeriods: [],
};

export const createEmptyMediaOptions = (): MediaPostProcessOptions => ({
  ...DEFAULT_OPTIONS,
  subtitleLangs: [],
  audioFormatIds: [],
  adKeywords: [],
  selectedDashPeriods: [],
});

const parseRecordLimitToSeconds = (raw: string): number | undefined => {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(':');
  if (parts.length === 1) {
    const secs = Number.parseInt(parts[0], 10);
    return Number.isFinite(secs) && secs >= 1 && secs <= 86_400 ? secs : undefined;
  }
  if (parts.length !== 2 && parts.length !== 3) return undefined;
  if (parts.some(p => !/^\d{1,2}$/.test(p))) return undefined;
  const nums = parts.map(p => Number.parseInt(p, 10));
  const [h, m, s] = parts.length === 2 ? [0, nums[0], nums[1]] : [nums[0], nums[1], nums[2]];
  if (s >= 60 || (parts.length === 3 && m >= 60)) return undefined;
  const total = h * 3600 + m * 60 + s;
  return total >= 1 && total <= 86_400 ? total : undefined;
};

const formatSecondsToHms = (secs?: number): string => {
  if (!secs || !Number.isFinite(secs) || secs <= 0) return '';
  const total = Math.trunc(secs);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
};

const formatDurationShort = (secs?: number | null): string => {
  if (!secs || !Number.isFinite(secs) || secs <= 0) return '';
  const total = Math.round(secs);
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
};

export const MediaOptionsPanel: React.FC<MediaOptionsPanelProps> = ({
  options,
  subtitles = [],
  audioTracks = [],
  dashPeriods = [],
  isAudioOnly,
  isLive = false,
  liveStatus,
  hasEncryptedFormats = false,
  streamProtocol,
  decryptionConfig,
  onChange,
  onDecryptionChange,
}) => {
  const { t } = useTranslation();
  const limitInputId = useId();
  const isLiveLike = isLive || liveStatus === 'is_live' || liveStatus === 'is_upcoming';
  const isStreamProtocol = streamProtocol === 'hls' || streamProtocol === 'dash' || streamProtocol === 'ism';

  const selectedAudioIds = options.audioFormatIds && options.audioFormatIds.length > 0
    ? options.audioFormatIds
    : options.audioFormatId
      ? [options.audioFormatId]
      : [];

  const hasDecryption = Boolean(
    decryptionConfig && (decryptionConfig.cencKeys.length > 0 || decryptionConfig.hlsKey)
  );
  const hasAdvancedValues = Boolean(
    options.timeRangeStart
    || options.timeRangeEnd
    || options.strictSegments
    || options.appendUrlParams
    || options.hlsSplitDiscontinuity
    || (options.adKeywords && options.adKeywords.length > 0)
    || (options.selectedDashPeriods && options.selectedDashPeriods.length > 0)
    || hasDecryption
  );
  const hasActiveOptions =
    options.subtitleMode !== 'none'
    || selectedAudioIds.length > 0
    || options.embedMetadata
    || options.embedThumbnail
    || options.embedChapters
    || options.sponsorBlock !== 'off'
    || options.liveFromStart
    || Boolean(options.liveRecordLimitSecs)
    || options.waitForVideo
    || hasAdvancedValues;

  const [expanded, setExpanded] = useState(
    hasActiveOptions || audioTracks.length >= 2 || isLiveLike || hasEncryptedFormats || dashPeriods.length >= 2
  );
  const [advancedExpanded, setAdvancedExpanded] = useState(
    hasAdvancedValues || hasEncryptedFormats || dashPeriods.length >= 2
  );
  const [customLangInput, setCustomLangInput] = useState('');
  const [showAllSubtitles, setShowAllSubtitles] = useState(false);
  const [liveLimitText, setLiveLimitText] = useState(() => formatSecondsToHms(options.liveRecordLimitSecs));
  const [adKeywordInput, setAdKeywordInput] = useState(() => (options.adKeywords ?? []).join(', '));
  const [decryptMode, setDecryptMode] = useState<'cenc' | 'hls'>(() => (
    decryptionConfig?.hlsKey ? 'hls' : 'cenc'
  ));
  const [cencKeysText, setCencKeysText] = useState(() => (decryptionConfig?.cencKeys ?? []).join('\n'));
  const [hlsKeyText, setHlsKeyText] = useState(() => decryptionConfig?.hlsKey ?? '');
  const [hlsIvText, setHlsIvText] = useState(() => decryptionConfig?.hlsIv ?? '');
  const [showKeys, setShowKeys] = useState(false);

  const update = (patch: Partial<MediaPostProcessOptions>) => {
    onChange({ ...options, ...patch });
  };

  const toggleAudioTrack = (formatId: string) => {
    const exists = selectedAudioIds.includes(formatId);
    const nextIds = exists
      ? selectedAudioIds.filter(id => id !== formatId)
      : isAudioOnly
        ? [formatId]
        : [...selectedAudioIds, formatId].slice(0, 8);
    update({
      audioFormatIds: nextIds,
      audioFormatId: nextIds.length === 1 ? nextIds[0] : undefined,
    });
  };

  const toggleSubtitleLang = (lang: string) => {
    const exists = options.subtitleLangs.includes(lang);
    const nextLangs = exists
      ? options.subtitleLangs.filter(item => item !== lang)
      : [...options.subtitleLangs, lang].slice(0, 10);
    const track = subtitles.find(item => item.lang === lang);
    update({
      subtitleLangs: nextLangs,
      subtitleMode: nextLangs.length > 0 && options.subtitleMode === 'none'
        ? (isAudioOnly ? 'sidecar' : 'embed')
        : nextLangs.length === 0
          ? 'none'
          : options.subtitleMode,
      includeAutoSubtitles: options.includeAutoSubtitles || Boolean(!exists && track?.autoGenerated),
    });
  };

  const addCustomSubtitleLang = () => {
    const tokens = customLangInput
      .split(/[\s,;]+/)
      .map(token => token.trim())
      .filter(token => (
        /^[A-Za-z][A-Za-z0-9_-]{0,23}$/.test(token)
        && token.toLowerCase() !== 'live_chat'
        && token.toLowerCase() !== 'all'
      ));
    if (tokens.length === 0) return;
    const nextLangs = Array.from(new Set([...options.subtitleLangs, ...tokens])).slice(0, 10);
    update({
      subtitleLangs: nextLangs,
      subtitleMode: options.subtitleMode === 'none'
        ? (isAudioOnly ? 'sidecar' : 'embed')
        : options.subtitleMode,
    });
    setCustomLangInput('');
  };

  const commitAdKeywords = (raw: string) => {
    const keywords = Array.from(new Set(
      raw
        .split(/[\n,;]+/)
        .map(v => v.trim())
        .filter(v => v.length > 0 && v.length <= 128)
    )).slice(0, 16);
    update({ adKeywords: keywords });
  };

  const toggleDashPeriod = (periodId: string) => {
    const allIds = dashPeriods.map(p => p.id);
    const currentSelected = options.selectedDashPeriods.length === 0
      ? allIds
      : options.selectedDashPeriods;
    const exists = currentSelected.includes(periodId);
    const next = exists
      ? currentSelected.filter(id => id !== periodId)
      : [...currentSelected, periodId];
    if (next.length === 0) return; // Always keep at least one period
    update({
      selectedDashPeriods: next.length === allIds.length ? [] : next,
    });
  };

  const emitDecryption = (mode: 'cenc' | 'hls', cencRaw: string, hlsKeyRaw: string, hlsIvRaw: string) => {
    if (!onDecryptionChange) return;
    if (mode === 'cenc') {
      const keys = cencRaw
        .split(/[\n,;]+/)
        .map(v => v.trim())
        .filter(Boolean)
        .slice(0, 16);
      onDecryptionChange(keys.length > 0 ? { cencKeys: keys } : undefined);
    } else {
      const cleanKey = hlsKeyRaw.trim();
      const cleanIv = hlsIvRaw.trim();
      onDecryptionChange(
        cleanKey
          ? { cencKeys: [], hlsKey: cleanKey, ...(cleanIv ? { hlsIv: cleanIv } : {}) }
          : undefined
      );
    }
  };

  const activeSummaryCount =
    (options.subtitleMode !== 'none' && options.subtitleLangs.length > 0 ? 1 : 0)
    + (selectedAudioIds.length > 0 ? 1 : 0)
    + (options.embedMetadata ? 1 : 0)
    + (options.embedThumbnail ? 1 : 0)
    + (options.embedChapters ? 1 : 0)
    + (options.sponsorBlock !== 'off' ? 1 : 0)
    + (options.timeRangeStart || options.timeRangeEnd ? 1 : 0)
    + (options.liveFromStart || options.liveRecordLimitSecs || options.waitForVideo ? 1 : 0)
    + (options.strictSegments || options.appendUrlParams || options.hlsSplitDiscontinuity ? 1 : 0)
    + ((options.adKeywords?.length ?? 0) > 0 ? 1 : 0)
    + ((options.selectedDashPeriods?.length ?? 0) > 0 ? 1 : 0)
    + (hasDecryption ? 1 : 0);

  const visibleSubtitles = showAllSubtitles ? subtitles : subtitles.slice(0, 24);
  const hiddenSubtitleCount = Math.max(0, subtitles.length - visibleSubtitles.length);

  return (
    <div className="mt-3 rounded-lg border border-border-color/70 bg-bg-input/40 relative z-10">
      <button
        type="button"
        onClick={() => setExpanded(open => !open)}
        aria-expanded={expanded}
        className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-text-primary hover:bg-item-hover/50 transition-colors rounded-lg"
      >
        <span className="flex items-center gap-1.5">
          <Sparkles size={13} className="text-purple-500" aria-hidden="true" />
          <span>{t($ => $.addDownloads.mediaOptions)}</span>
          {isLiveLike && (
            <span className="rounded-full bg-red-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-red-400">
              {liveStatus === 'is_upcoming' ? t($ => $.addDownloads.streamUpcoming) : t($ => $.addDownloads.streamLive)}
            </span>
          )}
          {hasEncryptedFormats && (
            <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-400">
              {t($ => $.addDownloads.streamEncrypted)}
            </span>
          )}
          {activeSummaryCount > 0 && (
            <span className="rounded-full bg-purple-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-purple-400">
              {activeSummaryCount}
            </span>
          )}
        </span>
        {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
      </button>

      {expanded && (
        <div className="space-y-3 border-t border-border-color/60 px-3 py-2.5 text-xs">
          {/* Live recording controls */}
          {isLiveLike && (
            <div className="space-y-2 rounded-md border border-red-500/25 bg-red-500/5 p-2.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-red-400">
                <Radio size={12} aria-hidden="true" />
                <span>{t($ => $.addDownloads.liveRecordingTitle)}</span>
              </div>
              <div className="flex flex-wrap gap-3">
                <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={options.liveFromStart}
                    onChange={event => update({ liveFromStart: event.target.checked })}
                    className="add-download-checkbox"
                  />
                  <span>{t($ => $.addDownloads.liveFromStart)}</span>
                </label>
                <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={options.waitForVideo}
                    onChange={event => update({ waitForVideo: event.target.checked })}
                    className="add-download-checkbox"
                  />
                  <span>{t($ => $.addDownloads.waitForLiveStream)}</span>
                </label>
                <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={options.hlsUseMpegts}
                    onChange={event => update({ hlsUseMpegts: event.target.checked })}
                    className="add-download-checkbox"
                  />
                  <span>{t($ => $.addDownloads.liveMpegtsSafe)}</span>
                </label>
              </div>
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={limitInputId} className="text-[11px] text-text-secondary">
                  {t($ => $.addDownloads.liveRecordLimit)}
                </label>
                <input
                  id={limitInputId}
                  type="text"
                  dir="ltr"
                  value={liveLimitText}
                  onChange={event => {
                    const next = event.target.value;
                    setLiveLimitText(next);
                    update({ liveRecordLimitSecs: parseRecordLimitToSeconds(next) });
                  }}
                  onBlur={() => {
                    setLiveLimitText(formatSecondsToHms(options.liveRecordLimitSecs));
                  }}
                  placeholder="00:30:00"
                  className="add-download-control w-28 px-2 py-1 text-[11px] font-mono"
                />
              </div>
            </div>
          )}

          {/* Multi-audio track picker (supports selecting 1 or multiple tracks to mux) */}
          {audioTracks.length >= 2 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-[11px] font-medium text-text-secondary">
                  <Headphones size={12} aria-hidden="true" />
                  <span>{t($ => $.addDownloads.audioTrack)}</span>
                  {selectedAudioIds.length >= 2 && (
                    <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                      {t($ => $.addDownloads.multiAudioCount, { count: selectedAudioIds.length })}
                    </span>
                  )}
                </span>
                {selectedAudioIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => update({ audioFormatIds: [], audioFormatId: undefined })}
                    className="text-[10px] text-text-muted hover:text-text-primary underline"
                  >
                    {t($ => $.addDownloads.audioTrackDefault)}
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto py-0.5">
                {audioTracks.map(track => {
                  const selected = selectedAudioIds.includes(track.formatId);
                  return (
                    <button
                      key={track.formatId}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => toggleAudioTrack(track.formatId)}
                      className={`rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
                        selected
                          ? 'border-accent bg-accent/15 text-accent font-medium'
                          : 'border-border-modal bg-bg-input text-text-secondary hover:bg-item-hover'
                      }`}
                    >
                      {track.label}
                    </button>
                  );
                })}
              </div>
              {!isAudioOnly && (
                <p className="text-[10px] text-text-muted">
                  {t($ => $.addDownloads.multiAudioHint)}
                </p>
              )}
            </div>
          )}

          {/* Subtitles */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-[11px] font-medium text-text-secondary">
                <Captions size={12} aria-hidden="true" />
                <span>{t($ => $.addDownloads.subtitles)}</span>
              </span>
              <div className="flex rounded-md border border-border-modal bg-bg-input p-0.5 text-[10px]">
                {(['none', 'embed', 'sidecar', 'only'] as MediaSubtitleMode[]).map(mode => {
                  const disabled = mode === 'embed' && isAudioOnly;
                  const effectiveMode = isAudioOnly && options.subtitleMode === 'embed'
                    ? 'sidecar'
                    : options.subtitleMode;
                  const active = effectiveMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        const autoSelected = mode !== 'none' && options.subtitleLangs.length === 0 ? subtitles[0] : undefined;
                        update({
                          subtitleMode: mode,
                          subtitleLangs: autoSelected ? [autoSelected.lang] : options.subtitleLangs,
                          includeAutoSubtitles: options.includeAutoSubtitles || Boolean(autoSelected?.autoGenerated),
                        });
                      }}
                      className={`rounded px-2 py-0.5 transition-colors disabled:opacity-40 ${
                        active ? 'bg-accent text-accent-foreground font-semibold' : 'text-text-secondary hover:bg-item-hover'
                      }`}
                    >
                      {mode === 'none'
                        ? t($ => $.addDownloads.subtitlesOff)
                        : mode === 'embed'
                          ? t($ => $.addDownloads.subtitlesEmbed)
                          : mode === 'sidecar'
                            ? t($ => $.addDownloads.subtitlesSidecar)
                            : t($ => $.addDownloads.subtitlesOnly)}
                    </button>
                  );
                })}
              </div>
            </div>

            {options.subtitleMode !== 'none' && (
              <div className="space-y-1.5">
                {(options.subtitleMode === 'sidecar' || options.subtitleMode === 'only') && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-text-secondary">
                      {t($ => $.addDownloads.subtitleFormat)}
                    </span>
                    <div className="flex rounded-md border border-border-modal bg-bg-input p-0.5 text-[10px]">
                      {(['srt', 'vtt', 'original'] as MediaSubtitleFormat[]).map(fmt => (
                        <button
                          key={fmt}
                          type="button"
                          onClick={() => update({ subtitleFormat: fmt })}
                          className={`rounded px-2 py-0.5 uppercase transition-colors ${
                            (options.subtitleFormat ?? 'srt') === fmt
                              ? 'bg-accent text-accent-foreground font-semibold'
                              : 'text-text-secondary hover:bg-item-hover'
                          }`}
                        >
                          {fmt === 'original' ? t($ => $.addDownloads.subtitleFormatOriginal) : fmt.toUpperCase()}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {subtitles.length > 0 && (
                  <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto py-0.5">
                    {visibleSubtitles.map(track => {
                      const selected = options.subtitleLangs.includes(track.lang);
                      return (
                        <button
                          key={track.lang}
                          type="button"
                          dir="ltr"
                          aria-pressed={selected}
                          onClick={() => toggleSubtitleLang(track.lang)}
                          className={`rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
                            selected
                              ? 'border-accent bg-accent/15 text-accent font-medium'
                              : 'border-border-modal bg-bg-input text-text-secondary hover:bg-item-hover'
                          }`}
                          title={track.autoGenerated
                            ? `${track.label} (${track.lang}) — ${t($ => $.addDownloads.includeAutoSubtitles)}`
                            : `${track.label} (${track.lang})`}
                        >
                          {track.lang}{track.autoGenerated ? ' (CC)' : ''}
                        </button>
                      );
                    })}
                    {hiddenSubtitleCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowAllSubtitles(true)}
                        className="rounded-full border border-border-modal bg-bg-input px-2 py-0.5 text-[10px] text-text-muted hover:bg-item-hover hover:text-text-primary"
                      >
                        +{hiddenSubtitleCount}
                      </button>
                    )}
                  </div>
                )}

                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    dir="ltr"
                    value={customLangInput}
                    onChange={event => setCustomLangInput(event.target.value)}
                    onKeyDown={event => {
                      if (event.key === 'Enter') {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        event.preventDefault();
                        addCustomSubtitleLang();
                      }
                    }}
                    placeholder={t($ => $.settings.downloads.defaultSubtitleLangsPlaceholder)}
                    aria-label={t($ => $.addDownloads.subtitleLanguages)}
                    className="add-download-control flex-1 px-2 py-1 text-[11px] font-mono"
                  />
                  <button
                    type="button"
                    onClick={addCustomSubtitleLang}
                    aria-label={t($ => $.addDownloads.subtitleLanguages)}
                    className="app-button px-2 py-1 text-[11px]"
                  >
                    +
                  </button>
                </div>

                {options.subtitleLangs.length === 0 ? (
                  <p className="text-[10px] text-text-muted">
                    {t($ => $.settings.downloads.defaultSubtitleLangsPlaceholder)}
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-1">
                    {options.subtitleLangs.map(lang => (
                      <button
                        key={lang}
                        type="button"
                        dir="ltr"
                        onClick={() => toggleSubtitleLang(lang)}
                        className="inline-flex items-center gap-1 rounded bg-purple-500/15 px-1.5 py-0.5 text-[10px] font-mono text-purple-400 hover:bg-purple-500/25"
                      >
                        <span>{lang}</span>
                        <span aria-hidden="true">×</span>
                      </button>
                    ))}
                  </div>
                )}

                <label className="flex items-center gap-2 text-[11px] text-text-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={options.includeAutoSubtitles}
                    onChange={event => update({ includeAutoSubtitles: event.target.checked })}
                    className="add-download-checkbox"
                  />
                  <span>{t($ => $.addDownloads.includeAutoSubtitles)}</span>
                </label>
              </div>
            )}
          </div>

          {/* Post-processing toggles */}
          {options.subtitleMode !== 'only' && (
            <>
              <div className="flex flex-wrap gap-2 pt-0.5">
                <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={options.embedMetadata}
                    onChange={event => update({ embedMetadata: event.target.checked })}
                    className="add-download-checkbox"
                  />
                  <span>{t($ => $.addDownloads.embedMetadata)}</span>
                </label>
                <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={options.embedThumbnail}
                    onChange={event => update({ embedThumbnail: event.target.checked })}
                    className="add-download-checkbox"
                  />
                  <span>{t($ => $.addDownloads.embedThumbnail)}</span>
                </label>
                <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={options.embedChapters}
                    onChange={event => update({ embedChapters: event.target.checked })}
                    className="add-download-checkbox"
                  />
                  <span>{t($ => $.addDownloads.embedChapters)}</span>
                </label>
              </div>

              {/* SponsorBlock */}
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-text-secondary">
                  {t($ => $.addDownloads.sponsorBlock)}
                </span>
                <div className="flex rounded-md border border-border-modal bg-bg-input p-0.5 text-[10px]">
                  {(['off', 'mark', 'remove'] as SponsorBlockMode[]).map(mode => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => update({ sponsorBlock: mode })}
                      className={`rounded px-2 py-0.5 transition-colors ${
                        options.sponsorBlock === mode
                          ? 'bg-accent text-accent-foreground font-semibold'
                          : 'text-text-secondary hover:bg-item-hover'
                      }`}
                    >
                      {mode === 'off'
                        ? t($ => $.addDownloads.sponsorBlockOff)
                        : mode === 'mark'
                          ? t($ => $.addDownloads.sponsorBlockMark)
                          : t($ => $.addDownloads.sponsorBlockRemove)}
                    </button>
                  ))}
                </div>
              </div>

              {/* Advanced Stream Options (Time range, HLS/DASH controls, Multi-period, Decryption key) */}
              <div className="border-t border-border-color/50 pt-2">
                <button
                  type="button"
                  onClick={() => setAdvancedExpanded(open => !open)}
                  aria-expanded={advancedExpanded}
                  className="flex w-full items-center justify-between text-[11px] font-medium text-text-secondary hover:text-text-primary transition-colors"
                >
                  <span className="flex items-center gap-1.5">
                    <SlidersHorizontal size={12} aria-hidden="true" />
                    <span>{t($ => $.addDownloads.advancedStreamOptions)}</span>
                    {streamProtocol && (
                      <span className="rounded bg-bg-input px-1.5 py-0.5 text-[9px] font-mono uppercase text-text-muted">
                        {streamProtocol}
                      </span>
                    )}
                  </span>
                  {advancedExpanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                </button>

                {advancedExpanded && (
                  <div className="mt-2.5 space-y-2.5">
                    {/* Partial time range for VOD */}
                    {!isLiveLike && (
                      <div className="space-y-1">
                        <span className="flex items-center gap-1.5 text-[11px] font-medium text-text-secondary">
                          <Scissors size={11} aria-hidden="true" />
                          <span>{t($ => $.addDownloads.timeRange)}</span>
                        </span>
                        <div className="grid grid-cols-2 gap-2">
                          <input
                            type="text"
                            dir="ltr"
                            value={options.timeRangeStart ?? ''}
                            onChange={event => update({ timeRangeStart: event.target.value.trim() || undefined })}
                            placeholder={t($ => $.addDownloads.timeRangeStartPlaceholder)}
                            aria-label={t($ => $.addDownloads.timeRangeStart)}
                            className="add-download-control px-2 py-1 text-[11px] font-mono"
                          />
                          <input
                            type="text"
                            dir="ltr"
                            value={options.timeRangeEnd ?? ''}
                            onChange={event => update({ timeRangeEnd: event.target.value.trim() || undefined })}
                            placeholder={t($ => $.addDownloads.timeRangeEndPlaceholder)}
                            aria-label={t($ => $.addDownloads.timeRangeEnd)}
                            className="add-download-control px-2 py-1 text-[11px] font-mono"
                          />
                        </div>
                      </div>
                    )}

                    {/* Stream resilience & manifest flags */}
                    <div className="flex flex-wrap gap-x-3 gap-y-1.5">
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer">
                        <input
                          type="checkbox"
                          checked={options.strictSegments}
                          onChange={event => update({ strictSegments: event.target.checked })}
                          className="add-download-checkbox"
                        />
                        <span>{t($ => $.addDownloads.strictSegments)}</span>
                      </label>
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer">
                        <input
                          type="checkbox"
                          checked={options.appendUrlParams}
                          onChange={event => update({ appendUrlParams: event.target.checked })}
                          className="add-download-checkbox"
                        />
                        <span>{t($ => $.addDownloads.appendUrlParams)}</span>
                      </label>
                      {(isStreamProtocol || !streamProtocol) && (
                        <label className="inline-flex items-center gap-1.5 text-[11px] text-text-secondary cursor-pointer">
                          <input
                            type="checkbox"
                            checked={options.hlsSplitDiscontinuity}
                            onChange={event => update({ hlsSplitDiscontinuity: event.target.checked })}
                            className="add-download-checkbox"
                          />
                          <span>{t($ => $.addDownloads.hlsSplitDiscontinuity)}</span>
                        </label>
                      )}
                    </div>

                    {/* Multi-period DASH selector */}
                    {dashPeriods.length >= 2 && (
                      <div className="space-y-1">
                        <span className="flex items-center gap-1.5 text-[11px] font-medium text-text-secondary">
                          <Layers size={11} aria-hidden="true" />
                          <span>{t($ => $.addDownloads.dashPeriods)}</span>
                        </span>
                        <div className="flex flex-wrap gap-1">
                          {dashPeriods.map(period => {
                            const selected = options.selectedDashPeriods.length === 0
                              || options.selectedDashPeriods.includes(period.id);
                            const dur = formatDurationShort(period.durationSeconds);
                            return (
                              <button
                                key={`${period.index}-${period.id}`}
                                type="button"
                                aria-pressed={selected}
                                onClick={() => toggleDashPeriod(period.id)}
                                className={`rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
                                  selected
                                    ? 'border-accent bg-accent/15 text-accent font-medium'
                                    : 'border-border-modal bg-bg-input text-text-muted line-through'
                                }`}
                              >
                                #{period.index + 1} ({period.id}){dur ? ` · ${dur}` : ''}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Ad-segment URL keywords */}
                    <div className="space-y-1">
                      <label className="block text-[11px] text-text-secondary">
                        {t($ => $.addDownloads.adKeywords)}
                      </label>
                      <input
                        type="text"
                        dir="ltr"
                        value={adKeywordInput}
                        onChange={event => {
                          setAdKeywordInput(event.target.value);
                          commitAdKeywords(event.target.value);
                        }}
                        placeholder={t($ => $.addDownloads.adKeywordsPlaceholder)}
                        className="add-download-control w-full px-2 py-1 text-[11px] font-mono"
                      />
                    </div>

                    {/* Authorized user-supplied decryption keys */}
                    {onDecryptionChange && (
                      <div className="space-y-1.5 rounded-md border border-border-color/60 bg-bg-input/50 p-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 text-[11px] font-medium text-text-secondary">
                            <KeyRound size={11} className="text-amber-400" aria-hidden="true" />
                            <span>{t($ => $.addDownloads.decryptionKeyTitle)}</span>
                          </span>
                          <div className="flex items-center gap-1">
                            <div className="flex rounded border border-border-modal bg-bg-input p-0.5 text-[10px]">
                              <button
                                type="button"
                                onClick={() => {
                                  setDecryptMode('cenc');
                                  emitDecryption('cenc', cencKeysText, hlsKeyText, hlsIvText);
                                }}
                                className={`rounded px-1.5 py-0.5 ${
                                  decryptMode === 'cenc' ? 'bg-accent text-accent-foreground font-semibold' : 'text-text-secondary'
                                }`}
                              >
                                CENC
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setDecryptMode('hls');
                                  emitDecryption('hls', cencKeysText, hlsKeyText, hlsIvText);
                                }}
                                className={`rounded px-1.5 py-0.5 ${
                                  decryptMode === 'hls' ? 'bg-accent text-accent-foreground font-semibold' : 'text-text-secondary'
                                }`}
                              >
                                HLS AES-128
                              </button>
                            </div>
                            <button
                              type="button"
                              onClick={() => setShowKeys(v => !v)}
                              className="app-icon-button p-1 text-text-muted hover:text-text-primary"
                              aria-label={showKeys ? t($ => $.addDownloads.hideKey) : t($ => $.addDownloads.showKey)}
                              title={showKeys ? t($ => $.addDownloads.hideKey) : t($ => $.addDownloads.showKey)}
                            >
                              {showKeys ? <EyeOff size={12} /> : <Eye size={12} />}
                            </button>
                          </div>
                        </div>

                        {decryptMode === 'cenc' ? (
                          <input
                            type={showKeys ? 'text' : 'password'}
                            dir="ltr"
                            autoComplete="off"
                            spellCheck={false}
                            value={cencKeysText}
                            onChange={event => {
                              setCencKeysText(event.target.value);
                              emitDecryption('cenc', event.target.value, hlsKeyText, hlsIvText);
                            }}
                            placeholder={t($ => $.addDownloads.decryptionCencPlaceholder)}
                            aria-label={t($ => $.addDownloads.decryptionKeyTitle)}
                            className="add-download-control w-full px-2 py-1 text-[11px] font-mono"
                          />
                        ) : (
                          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                            <input
                              type={showKeys ? 'text' : 'password'}
                              dir="ltr"
                              autoComplete="off"
                              spellCheck={false}
                              value={hlsKeyText}
                              onChange={event => {
                                setHlsKeyText(event.target.value);
                                emitDecryption('hls', cencKeysText, event.target.value, hlsIvText);
                              }}
                              placeholder={t($ => $.addDownloads.decryptionHlsKeyPlaceholder)}
                              aria-label={t($ => $.addDownloads.decryptionHlsKeyPlaceholder)}
                              className="add-download-control px-2 py-1 text-[11px] font-mono"
                            />
                            <input
                              type={showKeys ? 'text' : 'password'}
                              dir="ltr"
                              autoComplete="off"
                              spellCheck={false}
                              value={hlsIvText}
                              onChange={event => {
                                setHlsIvText(event.target.value);
                                emitDecryption('hls', cencKeysText, hlsKeyText, event.target.value);
                              }}
                              placeholder={t($ => $.addDownloads.decryptionHlsIvPlaceholder)}
                              aria-label={t($ => $.addDownloads.decryptionHlsIvPlaceholder)}
                              className="add-download-control px-2 py-1 text-[11px] font-mono"
                            />
                          </div>
                        )}
                        <p className="text-[10px] text-text-muted">
                          {t($ => $.addDownloads.decryptionKeyNote)}
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
