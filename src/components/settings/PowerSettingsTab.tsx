import { useTranslation } from 'react-i18next';
import { useSettingsStore } from '../../store/useSettingsStore';

export const PowerSettingsTab = () => {
  const { t } = useTranslation();
  const preventsSleepWhileDownloading = useSettingsStore(state => state.preventsSleepWhileDownloading);
  const setPreventsSleepWhileDownloading = useSettingsStore(state => state.setPreventsSleepWhileDownloading);
  const preventsDisplaySleepWhileDownloading = useSettingsStore(state => state.preventsDisplaySleepWhileDownloading);
  const setPreventsDisplaySleepWhileDownloading = useSettingsStore(state => state.setPreventsDisplaySleepWhileDownloading);

  return (
    <div className="settings-pane max-w-[760px]">
      <h2 className="settings-section-title">{t($ => $.settings.power.title)}</h2>
      <div className="mac-settings-group">
        <label className="mac-settings-row cursor-default">
          <div className="settings-row-label">
            <span>{t($ => $.settings.power.preventSleep)}</span>
            <small>{t($ => $.settings.power.preventSleepDescription)}</small>
          </div>
          <input
            type="checkbox"
            role="switch"
            checked={preventsSleepWhileDownloading}
            onChange={(e) => setPreventsSleepWhileDownloading(e.target.checked)}
            className="mac-switch"
          />
        </label>

        <label className="mac-settings-row cursor-default">
          <div className="settings-row-label">
            <span>{t($ => $.settings.power.preventDisplaySleep)}</span>
            <small>{t($ => $.settings.power.preventDisplaySleepDescription)}</small>
          </div>
          <input
            type="checkbox"
            role="switch"
            checked={preventsDisplaySleepWhileDownloading}
            onChange={(e) => setPreventsDisplaySleepWhileDownloading(e.target.checked)}
            className="mac-switch"
          />
        </label>
      </div>
    </div>
  );
};
