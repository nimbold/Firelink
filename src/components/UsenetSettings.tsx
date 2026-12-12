import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { open } from '@tauri-apps/plugin-dialog';
import { invokeCommand as invoke, type NzbgetAction, type NzbgetEngine, type UsenetSettings as Configuration } from '../ipc';
import { useDownloadStore } from '../store/useDownloadStore';
import { beginDownloadWork } from '../store/downloadWorkBarrier';
import { isUsenetReference } from '../utils/downloads';
import { canPauseDownload } from '../utils/downloadActions';
import { formatDownloadBytes } from '../utils/downloadProgress';

export function UsenetSettings() {
  const { t } = useTranslation();
  const [configuration, setConfiguration] = useState<Configuration>();
  const saved = useRef<(Configuration & { hasCredentials: boolean }) | undefined>(undefined);
  const mounted = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [external, setExternal] = useState(false);
  const [server, setServer] = useState('http://127.0.0.1:6789');
  const [remoteUser, setRemoteUser] = useState('');
  const [remotePassword, setRemotePassword] = useState('');
  const [engine, setEngine] = useState<NzbgetEngine>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loadError, setLoadError] = useState(false);

  function applySettings(value: Configuration & { hasCredentials: boolean }) {
    saved.current = value;
    const { enabled, host, port, username, connections } = value;
    setConfiguration({ enabled, host, port, username, connections });
  }

  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    void invoke('get_usenet_settings').then(value => {
      if (!disposed) applySettings(value);
    }).catch(() => {
      if (!disposed) setLoadError(true);
    });
    return () => { disposed = true; mounted.current = false; };
  }, []);

  async function run(work: () => Promise<void>) {
    if (inFlight.current) return;
    const release = beginDownloadWork();
    if (!release) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      release();
      inFlight.current = false;
      setBusy(false);
    }
  }

  function manage(action: NzbgetAction) {
    void run(async () => {
      if (action === 'resetProvider' && !window.confirm(t($ => $.settings.usenet.resetConfirm))) return;
      if (action === 'remove' && !window.confirm(t($ => $.settings.usenet.removeConfirm))) return;
      if (action === 'forgetPassword' && !window.confirm(t($ => $.settings.usenet.forget))) return;
      const archive = action === 'offline'
        ? await open({ multiple: false, filters: [{ name: 'NZBGet ZIP', extensions: ['zip'] }] })
        : undefined;
      if (!mounted.current || (action === 'offline' && typeof archive !== 'string')) return;
      const clearing = action === 'forgetPassword' || action === 'resetProvider';
      const next = await invoke('manage_nzbget', {
        action, archive: typeof archive === 'string' ? archive : undefined,
        expected: action === 'update' ? engine?.update?.[0] : engine?.version,
      }).finally(async () => {
        if (clearing) {
          setPassword('');
          applySettings(await invoke('get_usenet_settings'));
        }
      });
      setEngine(next);
      if (action === 'check' && !next.update) setNotice(t($ => $.settings.usenet.current));
      if (clearing) setNotice(t($ => $.settings.usenet.cleared));
    });
  }

  function save(enabled: boolean) {
    if (!configuration) return;
    void run(async () => {
      if (!enabled) {
        const store = useDownloadStore.getState();
        for (const item of store.downloads) {
          if (isUsenetReference(item.url) && canPauseDownload(item.status) && item.status !== 'staged') {
            await store.pauseDownload(item.id);
          }
        }
      }
      const { host, port, username, connections } = enabled ? configuration : saved.current ?? configuration;
      try {
        await invoke('save_usenet_settings', {
          host, port, username, connections, enabled, ...(enabled && password ? { password } : {}),
        });
      } finally {
        setPassword('');
        const current = await invoke('get_usenet_settings');
        if (current.enabled !== saved.current?.enabled || current.hasCredentials !== saved.current?.hasCredentials) {
          applySettings(current);
        } else {
          saved.current = current;
        }
      }
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    save(true);
  }

  function remote(send: boolean) {
    void run(async () => {
      const path = send ? await open({ multiple: false, filters: [{ name: 'NZB', extensions: ['nzb'] }] }) : undefined;
      if (!mounted.current || (send && typeof path !== 'string')) return;
      const result = await invoke('external_nzbget', {
        server, username: remoteUser, password: remotePassword, path: typeof path === 'string' ? path : undefined,
      });
      setNotice(send ? t($ => $.settings.usenet.sent, { id: result })
        : t($ => $.settings.usenet.connected, { version: result }));
    });
  }

  function toggle() {
    if (saved.current) applySettings(saved.current);
    setExpanded(!expanded);
    setRemotePassword('');
    setPassword('');
    setNotice('');
    setError('');
    if (!expanded) {
      setExternal(false);
      manage('status');
    }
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
              aria-expanded={expanded} onClick={toggle}
            >
              {configuration.enabled ? t($ => $.settings.usenet.edit) : t($ => $.settings.usenet.setup)}
            </button>
          )}
        </div>
        {configuration && expanded && (
          <fieldset disabled={busy} className="min-w-0">
            <div className="mac-settings-row flex flex-wrap gap-2">
              <button className="app-button" type="button" aria-pressed={!external}
                onClick={() => { setExternal(false); setRemotePassword(''); manage('status'); }}>
                {t($ => $.settings.usenet.local)}
              </button>
              <button className="app-button" type="button" aria-pressed={external}
                onClick={() => { setExternal(true); setPassword(''); setError(''); setNotice(''); }}>
                {t($ => $.settings.usenet.external)}
              </button>
            </div>
            {external ? <>
              <p className="settings-group-footer">{t($ => $.settings.usenet.remoteHint)}</p>
              <label className="mac-settings-row settings-network-row">
                <span>{t($ => $.settings.usenet.address)}</span>
                <input className="app-control settings-network-input" dir="ltr" type="url"
                  value={server} onChange={event => {
                    setServer(event.target.value); setRemotePassword(''); setNotice('');
                  }} />
              </label>
              <label className="mac-settings-row settings-network-row">
                <span>{t($ => $.settings.usenet.username)}</span>
                <input className="app-control settings-network-input" autoComplete="off" value={remoteUser}
                  onChange={event => { setRemoteUser(event.target.value); setRemotePassword(''); }} />
              </label>
              <label className="mac-settings-row settings-network-row">
                <span>{t($ => $.settings.usenet.password)}</span>
                <input className="app-control settings-network-input" type="password" autoComplete="new-password"
                  value={remotePassword} onChange={event => setRemotePassword(event.target.value)} />
              </label>
              <div className="mac-settings-row flex flex-wrap gap-2">
                <button type="button" className="app-button" onClick={() => remote(false)}>{t($ => $.settings.usenet.test)}</button>
                <button type="button" className="app-button" onClick={() => remote(true)}>{t($ => $.settings.usenet.send)}</button>
              </div>
            </> : <>
              {engine && <>
                <div className="mac-settings-row settings-network-row">
                  <div className="settings-row-label">
                    <span>NZBGet {engine.version} · {engine.state === 'ready' ? t($ => $.settings.usenet.ready)
                      : engine.state === 'missing' ? t($ => $.settings.usenet.missing) : t($ => $.settings.usenet.damaged)}</span>
                    <small>{t($ => $.settings.usenet.sizes, {
                      download: formatDownloadBytes(engine.archiveBytes), disk: formatDownloadBytes(engine.installedBytes),
                    })} {engine.portable && t($ => $.settings.usenet.portable)}</small>
                  </div>
                </div>
                <div className="mac-settings-row flex flex-wrap gap-2">
                  {engine.state !== 'ready' && <button type="button" className="app-button"
                    onClick={() => manage(engine.state === 'missing' ? 'install' : 'repair')}>
                    {engine.state === 'missing' ? t($ => $.settings.usenet.install) : t($ => $.settings.usenet.repair)}
                  </button>}
                  <button type="button" className="app-button" onClick={() => manage('offline')}>{t($ => $.settings.usenet.offline)}</button>
                  <button type="button" className="app-button" onClick={() => manage('check')}>{t($ => $.settings.usenet.check)}</button>
                  {engine.update && <button type="button" className="app-button" onClick={() => manage('update')}>
                    {t($ => $.settings.usenet.update, { version: engine.update[0], size: formatDownloadBytes(engine.update[1]) })}
                  </button>}
                  {!configuration.enabled && engine.state !== 'missing' &&
                    <button type="button" className="app-button" onClick={() => manage('remove')}>{t($ => $.settings.usenet.remove)}</button>}
                </div>
              </>}
              {!configuration.enabled && (saved.current?.host || saved.current?.hasCredentials) && <div className="mac-settings-row flex flex-wrap gap-2">
                {saved.current?.hasCredentials && <button type="button" className="app-button" onClick={() => manage('forgetPassword')}>{t($ => $.settings.usenet.forget)}</button>}
                <button type="button" className="app-button" onClick={() => manage('resetProvider')}>{t($ => $.settings.usenet.reset)}</button>
              </div>}
              <form onSubmit={submit} aria-busy={busy}>
                <label className="mac-settings-row settings-network-row">
                  <span>{t($ => $.settings.usenet.host)}</span>
                  <input className="app-control settings-network-input" required
                    autoComplete="off" value={configuration.host}
                    onChange={event => { setPassword(''); setConfiguration({ ...configuration, host: event.target.value }); }}
                  />
                </label>
                <label className="mac-settings-row settings-network-row">
                  <span>{t($ => $.settings.usenet.port)}</span>
                  <input className="app-control settings-port-input" type="number" min={1} max={65535} required
                    value={configuration.port || ''}
                    onChange={event => { setPassword(''); setConfiguration({ ...configuration, port: Number(event.target.value) }); }}
                  />
                </label>
                <label className="mac-settings-row settings-network-row">
                  <span>{t($ => $.settings.usenet.username)}</span>
                  <input className="app-control settings-network-input" value={configuration.username}
                    autoComplete="off"
                    onChange={event => { setPassword(''); setConfiguration({ ...configuration, username: event.target.value }); }}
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
                  <button className="app-button" type="submit" disabled={engine?.state !== 'ready'}>
                    {t($ => $.settings.usenet.enable)}
                  </button>
                </div>
              </form>
            </>}
          </fieldset>
        )}
        {notice && <p className="settings-group-footer" role="status">{notice}</p>}
        {busy && <p className="settings-group-footer" role="status">{t($ => $.settings.usenet.saving)}</p>}
        {error && <p className="settings-group-footer" role="alert">{error}</p>}
        {loadError && <p className="settings-group-footer" role="alert">{t($ => $.settings.usenet.loadError)}</p>}
      </div>
    </section>
  );
}
