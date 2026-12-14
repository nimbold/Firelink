import { useTranslation } from 'react-i18next';
import type { ManualUpdateStatus } from './settings/AboutSettingsTab';

const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(1);

export function UpdateProgress({ status }: {
  status: Extract<ManualUpdateStatus, { type: 'downloading' }>;
}) {
  const { t } = useTranslation();
  const { version, downloadedBytes, totalBytes } = status;
  const percent = totalBytes && totalBytes > 0
    ? Math.min(100, Math.floor(downloadedBytes / totalBytes * 100))
    : undefined;
  const downloaded = megabytes(downloadedBytes);
  const label = totalBytes && percent !== undefined
    ? t($ => $.settings.about.downloadingUpdateProgress, {
        version, percent, downloaded, total: megabytes(totalBytes),
      })
    : t($ => $.settings.about.downloadingUpdate, { version, downloaded });

  return (
    <div className="space-y-2 text-xs text-text-secondary tabular-nums">
      <div>{label}</div>
      <div role="progressbar" aria-label={t($ => $.settings.about.stepDownloadPayload)}
        aria-valuenow={percent} aria-valuetext={label}
        className="h-2 overflow-hidden rounded-full bg-accent/15">
        <div className={percent === undefined
          ? 'h-full bg-accent update-progress-indeterminate'
          : 'h-full bg-accent motion-safe:transition-[width]'}
          style={{ width: percent === undefined ? undefined : `${percent}%` }} />
      </div>
    </div>
  );
}
