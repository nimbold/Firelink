import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MediaDefaults } from '../../bindings/MediaDefaults';
import type { MediaSubtitleFormat } from '../../bindings/MediaSubtitleFormat';
import type { MediaSubtitleMode } from '../../bindings/MediaSubtitleMode';
import type { SponsorBlockMode } from '../../bindings/SponsorBlockMode';

interface MediaDefaultsSettingsCardProps {
  defaults: MediaDefaults;
  onUpdate: (partial: Partial<MediaDefaults>) => void;
}

const parseSubtitleLangTokens = (raw: string): string[] => {
  const parsed = raw
    .split(/[\s,;]+/)
    .map(token => token.trim())
    .filter(token => (
      /^[A-Za-z][A-Za-z0-9_-]{0,23}$/.test(token)
      && token.toLowerCase() !== 'live_chat'
      && token.toLowerCase() !== 'all'
    ));
  return Array.from(new Set(parsed)).slice(0, 10);
};

export const MediaDefaultsSettingsCard: React.FC<MediaDefaultsSettingsCardProps> = ({
  defaults,
  onUpdate,
}) => {
  const { t } = useTranslation();
  const [langsText, setLangsText] = useState(defaults.subtitleLangs.join(', '));
  const debounceTimerRef = useRef<number | null>(null);
  const latestLangsTextRef = useRef(langsText);
  latestLangsTextRef.current = langsText;
  const latestOnUpdateRef = useRef(onUpdate);
  latestOnUpdateRef.current = onUpdate;

  useEffect(() => {
    const joined = defaults.subtitleLangs.join(', ');
    if (parseSubtitleLangTokens(latestLangsTextRef.current).join(',') !== defaults.subtitleLangs.join(',')) {
      setLangsText(joined);
    }
  }, [defaults.subtitleLangs]);

  useEffect(() => () => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
      latestOnUpdateRef.current({ subtitleLangs: parseSubtitleLangTokens(latestLangsTextRef.current) });
    }
  }, []);

  const commitSubtitleLangs = (raw: string, normalizeInput = true) => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const unique = parseSubtitleLangTokens(raw);
    onUpdate({ subtitleLangs: unique });
    if (normalizeInput) {
      setLangsText(unique.join(', '));
    }
  };

  return (
    <div id="settings-section-media-defaults">
      <h2 className="settings-section-title mt-6">{t($ => $.settings.downloads.mediaDefaultsTitle)}</h2>
      <p className="settings-section-description">
        {t($ => $.settings.downloads.mediaDefaultsDescription)}
      </p>
      <div className="mac-settings-group">
        <div className="mac-settings-row">
          <div className="settings-row-label">
            <span>{t($ => $.settings.downloads.preferredQuality)}</span>
          </div>
          <select
            value={defaults.preferredQuality}
            onChange={event => onUpdate({ preferredQuality: event.target.value })}
            className="app-control w-40"
            aria-label={t($ => $.settings.downloads.preferredQuality)}
          >
            <option value="best">{t($ => $.settings.downloads.preferredQualityBest)}</option>
            <option value="2160p">2160p (4K)</option>
            <option value="1440p">1440p (2K)</option>
            <option value="1080p">1080p</option>
            <option value="720p">720p</option>
            <option value="480p">480p</option>
            <option value="360p">360p</option>
            <option value="audio">{t($ => $.settings.downloads.preferredQualityAudioOnly)}</option>
          </select>
        </div>

        <div className="mac-settings-row">
          <div className="settings-row-label">
            <span>{t($ => $.settings.downloads.preferredVideoContainer)}</span>
          </div>
          <select
            value={defaults.preferredVideoContainer}
            onChange={event => onUpdate({ preferredVideoContainer: event.target.value })}
            className="app-control w-32"
            aria-label={t($ => $.settings.downloads.preferredVideoContainer)}
          >
            <option value="mkv">MKV</option>
            <option value="mp4">MP4</option>
            <option value="webm">WEBM</option>
          </select>
        </div>

        <div className="mac-settings-row">
          <div className="settings-row-label">
            <span>{t($ => $.settings.downloads.preferredAudioFormat)}</span>
          </div>
          <select
            value={defaults.preferredAudioFormat}
            onChange={event => onUpdate({ preferredAudioFormat: event.target.value })}
            className="app-control w-32"
            aria-label={t($ => $.settings.downloads.preferredAudioFormat)}
          >
            <option value="m4a">M4A</option>
            <option value="mp3">MP3</option>
            <option value="opus">OPUS</option>
          </select>
        </div>

        <div className="mac-settings-row">
          <div className="settings-row-label">
            <span>{t($ => $.settings.downloads.defaultSubtitles)}</span>
          </div>
          <select
            value={defaults.subtitleMode}
            onChange={event => onUpdate({ subtitleMode: event.target.value as MediaSubtitleMode })}
            className="app-control w-40"
            aria-label={t($ => $.settings.downloads.defaultSubtitles)}
          >
            <option value="none">{t($ => $.addDownloads.subtitlesOff)}</option>
            <option value="embed">{t($ => $.addDownloads.subtitlesEmbed)}</option>
            <option value="sidecar">{t($ => $.addDownloads.subtitlesSidecar)}</option>
            <option value="only">{t($ => $.addDownloads.subtitlesOnly)}</option>
          </select>
        </div>

        {(defaults.subtitleMode === 'sidecar' || defaults.subtitleMode === 'only') && (
          <div className="mac-settings-row">
            <div className="settings-row-label">
              <span>{t($ => $.addDownloads.subtitleFormat)}</span>
            </div>
            <select
              value={defaults.subtitleFormat ?? 'srt'}
              onChange={event => onUpdate({ subtitleFormat: event.target.value as MediaSubtitleFormat })}
              className="app-control w-32"
              aria-label={t($ => $.addDownloads.subtitleFormat)}
            >
              <option value="srt">SRT</option>
              <option value="vtt">VTT</option>
              <option value="original">{t($ => $.addDownloads.subtitleFormatOriginal)}</option>
            </select>
          </div>
        )}

        {defaults.subtitleMode !== 'none' && (
          <>
            <div className="mac-settings-row">
              <div className="settings-row-label">
                <span>{t($ => $.settings.downloads.defaultSubtitleLangs)}</span>
              </div>
              <input
                type="text"
                dir="ltr"
                value={langsText}
                onChange={event => {
                  const next = event.target.value;
                  setLangsText(next);
                  if (debounceTimerRef.current !== null) {
                    window.clearTimeout(debounceTimerRef.current);
                  }
                  debounceTimerRef.current = window.setTimeout(() => {
                    debounceTimerRef.current = null;
                    commitSubtitleLangs(next, false);
                  }, 400);
                }}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    commitSubtitleLangs(event.currentTarget.value, true);
                  }
                }}
                onBlur={event => commitSubtitleLangs(event.target.value, true)}
                placeholder={t($ => $.settings.downloads.defaultSubtitleLangsPlaceholder)}
                aria-label={t($ => $.settings.downloads.defaultSubtitleLangs)}
                className="app-control w-48 font-mono text-xs"
              />
            </div>
            <label className="mac-settings-row cursor-default">
              <div className="settings-row-label">
                <span>{t($ => $.addDownloads.includeAutoSubtitles)}</span>
              </div>
              <input
                type="checkbox"
                checked={defaults.includeAutoSubtitles}
                onChange={event => onUpdate({ includeAutoSubtitles: event.target.checked })}
                className="mac-switch"
              />
            </label>
          </>
        )}

        <label className="mac-settings-row cursor-default">
          <div className="settings-row-label">
            <span>{t($ => $.addDownloads.embedMetadata)}</span>
          </div>
          <input
            type="checkbox"
            checked={defaults.embedMetadata}
            onChange={event => onUpdate({ embedMetadata: event.target.checked })}
            className="mac-switch"
          />
        </label>

        <label className="mac-settings-row cursor-default">
          <div className="settings-row-label">
            <span>{t($ => $.addDownloads.embedThumbnail)}</span>
          </div>
          <input
            type="checkbox"
            checked={defaults.embedThumbnail}
            onChange={event => onUpdate({ embedThumbnail: event.target.checked })}
            className="mac-switch"
          />
        </label>

        <label className="mac-settings-row cursor-default">
          <div className="settings-row-label">
            <span>{t($ => $.addDownloads.embedChapters)}</span>
          </div>
          <input
            type="checkbox"
            checked={defaults.embedChapters}
            onChange={event => onUpdate({ embedChapters: event.target.checked })}
            className="mac-switch"
          />
        </label>

        <div className="mac-settings-row">
          <div className="settings-row-label">
            <span>{t($ => $.addDownloads.sponsorBlock)}</span>
          </div>
          <select
            value={defaults.sponsorBlock}
            onChange={event => onUpdate({ sponsorBlock: event.target.value as SponsorBlockMode })}
            className="app-control w-40"
            aria-label={t($ => $.addDownloads.sponsorBlock)}
          >
            <option value="off">{t($ => $.addDownloads.sponsorBlockOff)}</option>
            <option value="mark">{t($ => $.addDownloads.sponsorBlockMark)}</option>
            <option value="remove">{t($ => $.addDownloads.sponsorBlockRemove)}</option>
          </select>
        </div>

        <label className="mac-settings-row cursor-default">
          <div className="settings-row-label">
            <span>{t($ => $.addDownloads.strictSegments)}</span>
          </div>
          <input
            type="checkbox"
            checked={defaults.strictSegments === true}
            onChange={event => onUpdate({ strictSegments: event.target.checked })}
            className="mac-switch"
          />
        </label>

        <label className="mac-settings-row cursor-default">
          <div className="settings-row-label">
            <span>{t($ => $.addDownloads.liveMpegtsSafe)}</span>
          </div>
          <input
            type="checkbox"
            checked={defaults.hlsUseMpegtsLive !== false}
            onChange={event => onUpdate({ hlsUseMpegtsLive: event.target.checked })}
            className="mac-switch"
          />
        </label>
      </div>
    </div>
  );
};
