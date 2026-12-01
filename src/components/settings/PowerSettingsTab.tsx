import { useTranslation } from 'react-i18next';
import { useSettingsStore } from '../../store/useSettingsStore';

export const PowerSettingsTab = () => {
  const { t } = useTranslation();
  const preventsSleepWhileDownloading = useSettingsStore(state => state.preventsSleepWhileDownloading);
  const setPreventsSleepWhileDownloading = useSettingsStore(state => state.setPreventsSleepWhileDownloading);
  const preventsDisplaySleepWhileDownloading = useSettingsStore(state => state.preventsDisplaySleepWhileDownloading);
  const setPreventsDisplaySleepWhileDownloading = useSettingsStore(state => state.setPreventsDisplaySleepWhileDownloading);

  return (
    <div className="settings-pane space-y-6 max-w-[760px]">
      <h3 className="text-base font-bold text-text-primary border-b border-border-color/30 pb-2">{t($ => $.settings.power.title)}</h3>

      <label className="flex items-start gap-3 cursor-default select-none text-[13px] text-text-secondary">
        <input
          type="checkbox"
          checked={preventsSleepWhileDownloading}
          onChange={(e) => setPreventsSleepWhileDownloading(e.target.checked)}
          className="mt-0.5 rounded accent-accent"
        />
        <div>
          <p className="font-semibold text-text-primary">{t($ => $.settings.power.preventSleep)}</p>
          <p className="text-text-muted text-xs mt-0.5">{t($ => $.settings.power.preventSleepDescription)}</p>
        </div>
      </label>

      <label className="flex items-start gap-3 cursor-default select-none text-[13px] text-text-secondary">
        <input
          type="checkbox"
          checked={preventsDisplaySleepWhileDownloading}
          onChange={(e) => setPreventsDisplaySleepWhileDownloading(e.target.checked)}
          className="mt-0.5 rounded accent-accent"
        />
        <div>
          <p className="font-semibold text-text-primary">{t($ => $.settings.power.preventDisplaySleep)}</p>
          <p className="text-text-muted text-xs mt-0.5">{t($ => $.settings.power.preventDisplaySleepDescription)}</p>
        </div>
      </label>
    </div>
  );
};
