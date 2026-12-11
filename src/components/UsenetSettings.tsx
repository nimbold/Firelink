import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { invokeCommand as invoke, type UsenetSettings as Configuration } from '../ipc';

export function UsenetSettings() {
  const { t } = useTranslation();
  const [configuration, setConfiguration] = useState<Configuration>();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    let disposed = false;
    void invoke('get_usenet_settings').then(value => {
      if (!disposed) setConfiguration(value);
    }).catch(() => {
      if (!disposed) setLoadError(true);
    });
    return () => { disposed = true; };
  }, []);

  async function save(enabled: boolean) {
    if (!configuration || busy) return;
    setBusy(true);
    setError('');
    try {
      await invoke('save_usenet_settings', {
        ...configuration,
        enabled,
        ...(enabled && password ? { password } : {}),
      });
      setConfiguration(await invoke('get_usenet_settings'));
      setPassword('');
      setExpanded(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save(true);
  }

  return (
    <section className="mt-6" aria-labelledby="usenet-settings-title">
      <h2 id="usenet-settings-title" className="settings-section-title settings-network-section-title">
        {t($ => $.settings.usenet.title)}
      </h2>
      <div className="settings-group">
        <div className="mac-settings-row settings-network-row">
          <div className="settings-row-label">
            <span>{t($ => $.settings.usenet.title)}</span>
            <small>{t($ => $.settings.usenet.description)}</small>
          </div>
          {configuration && (
            <button type="button" className="app-button" disabled={busy}
              aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
            >
              {configuration.enabled ? t($ => $.settings.usenet.edit) : t($ => $.settings.usenet.setup)}
            </button>
          )}
        </div>
        {configuration && expanded && (
          <form onSubmit={submit} aria-busy={busy}>
            <fieldset disabled={busy}>
              <label className="mac-settings-row settings-network-row">
                <span>{t($ => $.settings.usenet.host)}</span>
                <input className="app-control settings-network-input" required
                  autoComplete="off" value={configuration.host}
                  onChange={event => setConfiguration({ ...configuration, host: event.target.value })}
                />
              </label>
              <label className="mac-settings-row settings-network-row">
                <span>{t($ => $.settings.usenet.port)}</span>
                <input className="app-control settings-port-input" type="number" min={1} max={65535} required
                  value={configuration.port || ''}
                  onChange={event => setConfiguration({ ...configuration, port: Number(event.target.value) })}
                />
              </label>
              <label className="mac-settings-row settings-network-row">
                <span>{t($ => $.settings.usenet.username)}</span>
                <input className="app-control settings-network-input" value={configuration.username}
                  autoComplete="off"
                  onChange={event => setConfiguration({ ...configuration, username: event.target.value })}
                />
              </label>
              <label className="mac-settings-row settings-network-row">
                <span>{t($ => $.settings.usenet.password)}</span>
                <input className="app-control settings-network-input" type="password" autoComplete="new-password"
                  value={password} onChange={event => setPassword(event.target.value)}
                />
              </label>
              <label className="mac-settings-row settings-network-row">
                <span>{t($ => $.settings.usenet.connections)}</span>
                <input className="app-control settings-port-input" type="number" min={1} max={32} required
                  value={configuration.connections || ''}
                  onChange={event => setConfiguration({ ...configuration, connections: Number(event.target.value) })}
                />
              </label>
              <div className="mac-settings-row settings-network-row">
                {configuration.enabled && (
                  <button className="app-button" type="button" onClick={() => void save(false)}>
                    {t($ => $.settings.usenet.disable)}
                  </button>
                )}
                <button className="app-button" type="submit">
                  {t($ => $.settings.usenet.enable)}
                </button>
              </div>
            </fieldset>
          </form>
        )}
        {busy && <p className="settings-group-footer" role="status">{t($ => $.settings.usenet.saving)}</p>}
        {error && <p className="settings-group-footer" role="alert">{error}</p>}
        {loadError && <p className="settings-group-footer" role="alert">{t($ => $.settings.usenet.loadError)}</p>}
      </div>
    </section>
  );
}
