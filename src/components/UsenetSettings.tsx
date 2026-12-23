import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  Download,
  FolderArchive,
  Globe,
  Info,
  KeyRound,
  Plug,
  PowerOff,
  RefreshCw,
  RotateCcw,
  Send,
  Server,
  Trash2,
  Wrench,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { open } from '@tauri-apps/plugin-dialog';
import {
  invokeCommand as invoke,
  type NzbgetAction,
  type NzbgetEngine,
  type UsenetSettings as Configuration,
  type UsenetSettingsResponse,
} from '../ipc';
import { getProxyArgs, useDownloadStore } from '../store/useDownloadStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { beginDownloadWork } from '../store/downloadWorkBarrier';
import { isUsenetReference } from '../utils/downloads';
import { canPauseDownload } from '../utils/downloadActions';
import { formatDownloadBytes } from '../utils/downloadProgress';

interface UsenetSettingsProps {
  refreshToken?: number;
}

const DEFAULT_REMOTE_SERVER = 'http://127.0.0.1:6789';

const INPUT_CLASS =
  'w-full bg-bg-input border border-border-modal rounded-md px-2.5 py-1.5 text-[13px] text-text-primary placeholder:text-text-muted/60 focus:outline-none focus:border-accent transition-colors disabled:opacity-60';

export function UsenetSettings({ refreshToken = 0 }: UsenetSettingsProps) {
  const { t } = useTranslation();
  const [configuration, setConfiguration] = useState<Configuration>();
  const [saved, setSaved] = useState<UsenetSettingsResponse>();
  const savedRef = useRef<UsenetSettingsResponse | undefined>(undefined);
  const mounted = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [external, setExternal] = useState(false);
  const [server, setServer] = useState(DEFAULT_REMOTE_SERVER);
  const [remoteUser, setRemoteUser] = useState('');
  const [remotePassword, setRemotePassword] = useState('');
  const [engine, setEngine] = useState<NzbgetEngine>();
  const [busy, setBusy] = useState(false);
  const [activeAction, setActiveAction] = useState<NzbgetAction | 'save' | 'remote' | null>(null);
  const inFlight = useRef(false);
  const engineMutationSeq = useRef(0);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [statusError, setStatusError] = useState('');
  const [notice, setNotice] = useState('');
  const [loadError, setLoadError] = useState(false);

  const applySettings = useCallback((value: UsenetSettingsResponse, scope: 'all' | 'local' | 'remote' = 'all') => {
    savedRef.current = value;
    setSaved(value);
    if (scope === 'all' || scope === 'local') {
      const { enabled, host, port, username, connections } = value;
      setConfiguration({ enabled, host, port, username, connections });
    }
    if (scope === 'all' || scope === 'remote') {
      setServer(value.remoteServer || DEFAULT_REMOTE_SERVER);
      setRemoteUser(value.remoteUsername ?? '');
    }
  }, []);

  function promptKeychainIfLocked(needsKeychain: boolean, force = false) {
    if (!needsKeychain) return;
    const settingsState = useSettingsStore.getState();
    if (force) {
      settingsState.setKeychainAccessReady?.(false);
      settingsState.setShowKeychainModal?.(true);
      return;
    }
    if (settingsState.keychainAccessReady === false) {
      settingsState.setShowKeychainModal?.(true);
    }
  }

  const probeEngineStatus = useCallback(() => {
    if (inFlight.current) return;
    const seq = ++engineMutationSeq.current;
    setStatusError('');
    void invoke('manage_nzbget', { action: 'status' })
      .then(next => {
        if (mounted.current && !inFlight.current && engineMutationSeq.current === seq) {
          setEngine(next);
          setStatusError('');
        }
      })
      .catch(cause => {
        if (mounted.current && !inFlight.current && engineMutationSeq.current === seq) {
          setStatusError(cause instanceof Error ? cause.message : String(cause));
        }
      });
  }, []);

  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    setLoadError(false);

    void invoke('get_usenet_settings')
      .then(value => {
        if (!disposed) applySettings(value);
      })
      .catch(() => {
        if (!disposed) setLoadError(true);
      });

    return () => {
      disposed = true;
      mounted.current = false;
    };
  }, [applySettings]);

  useEffect(() => {
    probeEngineStatus();
  }, [probeEngineStatus, refreshToken]);

  async function run(actionTag: NzbgetAction | 'save' | 'remote', work: () => Promise<void>) {
    if (inFlight.current) return;
    const release = beginDownloadWork();
    if (!release) return;
    inFlight.current = true;
    setBusy(true);
    setActiveAction(actionTag);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (cause) {
      if (mounted.current) {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (message.includes('Credential-store access')) {
          promptKeychainIfLocked(true, true);
        }
        setError(message);
      }
    } finally {
      release();
      inFlight.current = false;
      if (mounted.current) {
        setBusy(false);
        setActiveAction(null);
      }
    }
  }

  function manage(action: NzbgetAction) {
    void run(action, async () => {
      if (action === 'resetProvider' && !window.confirm(t($ => $.settings.usenet.resetConfirm))) return;
      if (action === 'resetRemoteServer' && !window.confirm(t($ => $.settings.usenet.resetRemoteConfirm))) return;
      if (action === 'remove' && !window.confirm(t($ => $.settings.usenet.removeConfirm))) return;
      if ((action === 'forgetPassword' || action === 'forgetRemotePassword') && !window.confirm(t($ => $.settings.usenet.forget))) return;
      const archive = action === 'offline'
        ? await open({ multiple: false, filters: [{ name: 'NZBGet ZIP', extensions: ['zip'] }] })
        : undefined;
      if (!mounted.current || (action === 'offline' && typeof archive !== 'string')) return;
      const clearingLocal = action === 'forgetPassword' || action === 'resetProvider';
      const clearingRemote = action === 'forgetRemotePassword' || action === 'resetRemoteServer';
      const clearing = clearingLocal || clearingRemote;
      if (clearingLocal) {
        promptKeychainIfLocked(Boolean(
          savedRef.current?.hasCredentials || savedRef.current?.hasPendingCredentialCleanup,
        ));
      }
      if (clearingRemote) {
        promptKeychainIfLocked(Boolean(
          savedRef.current?.remoteHasCredentials || savedRef.current?.remoteHasPendingCredentialCleanup,
        ));
      }
      const needsNetwork = action === 'check' || action === 'install' || action === 'repair' || action === 'update';
      const proxy = needsNetwork ? await getProxyArgs(useSettingsStore.getState()) : undefined;
      if (!mounted.current) return;
      engineMutationSeq.current += 1;
      setStatusError('');
      let next: NzbgetEngine;
      let succeeded = false;
      try {
        next = await invoke('manage_nzbget', {
          action,
          archive: typeof archive === 'string' ? archive : undefined,
          expected: action === 'update' ? engine?.update?.[0] : engine?.version,
          ...(needsNetwork ? { proxy } : {}),
        });
        succeeded = true;
      } finally {
        if (clearing && mounted.current) {
          const current = await invoke('get_usenet_settings').catch(() => undefined);
          if (mounted.current) {
            if (clearingLocal) setPassword('');
            if (clearingRemote) setRemotePassword('');
            if (current) {
              if (succeeded) {
                applySettings(current, clearingRemote ? 'remote' : 'local');
              } else {
                savedRef.current = current;
                setSaved(current);
              }
            }
          }
        }
      }
      if (!mounted.current) return;
      engineMutationSeq.current += 1;
      setEngine(next);
      if (action === 'check' && !next.update) setNotice(t($ => $.settings.usenet.current));
      if (clearing) setNotice(t($ => $.settings.usenet.cleared));
    });
  }

  function save(enabled: boolean) {
    if (!configuration) return;
    void run('save', async () => {
      if (!enabled) {
        const store = useDownloadStore.getState();
        for (const item of store.downloads) {
          if (isUsenetReference(item.url) && canPauseDownload(item.status) && item.status !== 'staged') {
            await store.pauseDownload(item.id);
          }
        }
      }
      const { host, port, username, connections } = enabled ? configuration : savedRef.current ?? configuration;
      if (enabled) {
        const retiringLocal = Boolean(savedRef.current?.hasCredentials)
          && (host.trim() !== savedRef.current?.host || port !== savedRef.current?.port || username.trim() !== savedRef.current?.username);
        const cleaningPendingLocal = Boolean(savedRef.current?.hasPendingCredentialCleanup);
        promptKeychainIfLocked(Boolean(password) || retiringLocal || cleaningPendingLocal);
      }
      let succeeded = false;
      try {
        await invoke('save_usenet_settings', {
          host,
          port,
          username,
          connections,
          enabled,
          ...(enabled && password ? { password } : {}),
        });
        succeeded = true;
      } finally {
        if (mounted.current) {
          if (succeeded) setPassword('');
          const current = await invoke('get_usenet_settings').catch(() => undefined);
          if (mounted.current && current) {
            if (succeeded || current.enabled !== savedRef.current?.enabled) {
              applySettings(current, 'local');
            } else {
              savedRef.current = current;
              setSaved(current);
            }
          }
        }
      }
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    save(true);
  }

  async function persistRemote(rawServer: string, rawUser: string, rawPassword?: string) {
    const trimmedServer = rawServer.trim();
    const trimmedUser = rawUser.trim();
    const retiringRemote = Boolean(savedRef.current?.remoteHasCredentials)
      && (trimmedServer !== savedRef.current?.remoteServer || trimmedUser !== (savedRef.current?.remoteUsername ?? ''));
    const cleaningPendingRemote = Boolean(savedRef.current?.remoteHasPendingCredentialCleanup);
    promptKeychainIfLocked(Boolean(rawPassword) || retiringRemote || cleaningPendingRemote);
    let succeeded = false;
    try {
      await invoke('save_remote_usenet_settings', {
        server: trimmedServer,
        username: trimmedUser,
        ...(rawPassword ? { password: rawPassword } : {}),
      });
      succeeded = true;
    } finally {
      if (mounted.current) {
        const current = await invoke('get_usenet_settings').catch(() => undefined);
        if (mounted.current && current) {
          if (succeeded) {
            setRemotePassword('');
            applySettings(current, 'remote');
          } else {
            savedRef.current = current;
            setSaved(current);
          }
        } else if (mounted.current && succeeded) {
          setRemotePassword('');
        }
      }
    }
  }

  function submitRemote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run('save', async () => {
      await persistRemote(server, remoteUser, remotePassword || undefined);
      if (mounted.current) setNotice(t($ => $.settings.usenet.saved));
    });
  }

  function remote(send: boolean) {
    void run('remote', async () => {
      const path = send ? await open({ multiple: false, filters: [{ name: 'NZB', extensions: ['nzb'] }] }) : undefined;
      if (!mounted.current || (send && typeof path !== 'string')) return;
      const trimmedServer = server.trim();
      const trimmedUser = remoteUser.trim();
      const usesSavedCreds = !remotePassword
        && Boolean(savedRef.current?.remoteHasCredentials)
        && trimmedServer === savedRef.current?.remoteServer
        && trimmedUser === (savedRef.current?.remoteUsername ?? '');
      promptKeychainIfLocked(usesSavedCreds);
      const result = await invoke('external_nzbget', {
        server: trimmedServer,
        username: trimmedUser,
        ...(remotePassword ? { password: remotePassword } : {}),
        path: typeof path === 'string' ? path : undefined,
      });
      if (mounted.current) {
        setNotice(
          send
            ? t($ => $.settings.usenet.sent, { id: result })
            : t($ => $.settings.usenet.connected, { version: result }),
        );
      }
      const needsSave =
        trimmedServer !== (savedRef.current?.remoteServer ?? '')
        || trimmedUser !== (savedRef.current?.remoteUsername ?? '')
        || Boolean(remotePassword);
      if (needsSave) {
        try {
          await persistRemote(trimmedServer, trimmedUser, remotePassword || undefined);
        } catch (cause) {
          if (mounted.current) {
            const message = cause instanceof Error ? cause.message : String(cause);
            if (message.includes('Credential-store access')) {
              promptKeychainIfLocked(true, true);
            }
            setError(message);
          }
        }
      }
    });
  }

  function toggle() {
    if (savedRef.current) applySettings(savedRef.current, 'all');
    const nextExpanded = !expanded;
    setExpanded(nextExpanded);
    setRemotePassword('');
    setPassword('');
    setNotice('');
    setError('');
    if (nextExpanded) {
      setExternal(
        !savedRef.current?.enabled
          && Boolean(
            savedRef.current?.remoteServer
            || savedRef.current?.remoteHasCredentials
            || savedRef.current?.remoteHasPendingCredentialCleanup,
          ),
      );
      if (!engine) {
        manage('status');
      } else {
        probeEngineStatus();
      }
    }
  }

  const engineStateBadge = (() => {
    if (!engine) {
      if (statusError) {
        return (
          <span className="inline-flex items-center gap-1 rounded-full border border-red-500/30 bg-red-500/15 px-2 py-0.5 text-[11px] font-medium text-red-400">
            <AlertCircle size={11} aria-hidden="true" />
            {t($ => $.settings.common.error)}
          </span>
        );
      }
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-border-modal bg-bg-input px-2 py-0.5 text-[11px] font-medium text-text-muted">
          {t($ => $.settings.common.checking)}
        </span>
      );
    }
    if (engine.state === 'ready') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-500">
          <CheckCircle2 size={11} aria-hidden="true" />
          {t($ => $.settings.usenet.ready)}
        </span>
      );
    }
    if (engine.state === 'damaged') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-500">
          <AlertTriangle size={11} aria-hidden="true" />
          {t($ => $.settings.usenet.damaged)}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-border-modal bg-bg-input px-2 py-0.5 text-[11px] font-medium text-text-muted">
        {t($ => $.settings.usenet.missing)}
      </span>
    );
  })();

  const engineStatusText = (() => {
    if (!engine) {
      if (statusError) {
        return <span className="text-red-500 font-medium">{t($ => $.settings.common.error)}</span>;
      }
      return <span className="text-text-muted font-medium">{t($ => $.settings.common.checking)}</span>;
    }
    if (engine.state === 'ready') {
      return <span className="text-green-500 font-medium">{t($ => $.settings.usenet.ready)}</span>;
    }
    if (engine.state === 'damaged') {
      return <span className="text-amber-500 font-medium">{t($ => $.settings.usenet.damaged)}</span>;
    }
    return <span className="text-text-muted font-medium">{t($ => $.settings.usenet.missing)}</span>;
  })();

  const isCheckingUpdates = busy && activeAction === 'check';
  const isInstallingEngine = busy && (activeAction === 'install' || activeAction === 'repair' || activeAction === 'update');
  const hasStoredLocalCredential = Boolean(saved?.hasCredentials || saved?.hasPendingCredentialCleanup);
  const hasStoredRemoteCredential = Boolean(saved?.remoteHasCredentials || saved?.remoteHasPendingCredentialCleanup);
  const hasConfiguredRemote = Boolean(saved?.remoteServer || hasStoredRemoteCredential);
  const usingSavedRemotePassword = !remotePassword
    && Boolean(saved?.remoteHasCredentials)
    && server.trim() === saved?.remoteServer
    && remoteUser.trim() === (saved?.remoteUsername ?? '');
  const usingSavedLocalPassword = !password
    && Boolean(saved?.hasCredentials)
    && configuration?.host.trim() === saved?.host
    && configuration?.port === saved?.port
    && configuration?.username.trim() === saved?.username;

  return (
    <section
      aria-labelledby="usenet-settings-title"
      className="border border-border-modal rounded-lg p-4 space-y-3.5 bg-item-hover/5"
    >
      {/* Card Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-modal pb-2.5">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h4
              id="usenet-settings-title"
              className="text-[13px] font-bold text-text-primary flex items-center gap-2 m-0"
            >
              <Server size={14} className="text-sky-500 shrink-0" aria-hidden="true" />
              <span>{t($ => $.settings.usenet.title)}</span>
            </h4>
            {engineStateBadge}
          </div>
          <p className="text-xs text-text-muted">{t($ => $.settings.usenet.description)}</p>
        </div>
        {configuration && (
          <button
            type="button"
            className={`app-button px-3 py-1.5 text-xs shrink-0 ${
              !expanded && !configuration.enabled && !hasConfiguredRemote && engine?.state === 'ready' ? 'app-button-primary' : ''
            }`}
            disabled={busy}
            aria-expanded={expanded}
            onClick={toggle}
          >
            <span>{configuration.enabled || hasConfiguredRemote ? t($ => $.settings.usenet.edit) : t($ => $.settings.usenet.setup)}</span>
            {expanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
          </button>
        )}
      </div>

      {/* Engine Summary (aligned with aria2 / Media Extractors cards) */}
      <div className="space-y-1.5">
        <div className="grid grid-cols-[100px_1fr] text-[13px] items-center gap-x-2">
          <span className="text-text-secondary font-semibold">NZBGet:</span>
          <span className="font-mono text-xs text-text-muted select-all truncate">
            {engine ? engine.version : t($ => $.settings.common.checking)}
          </span>
        </div>
        <div className="grid grid-cols-[100px_1fr] text-[13px] items-center gap-x-2">
          <span className="text-text-secondary">{t($ => $.settings.engine.status)}</span>
          {engineStatusText}
        </div>
        {saved?.remoteServer && (
          <div className="grid grid-cols-[100px_1fr] text-[13px] items-center gap-x-2">
            <span className="text-text-secondary">{t($ => $.settings.usenet.external)}:</span>
            <span className="font-mono text-xs text-text-muted select-all truncate" dir="ltr">
              {saved.remoteServer}
            </span>
          </div>
        )}
        {engine && (
          <p className="text-xs text-text-muted pt-0.5">
            {t($ => $.settings.usenet.sizes, {
              download: formatDownloadBytes(engine.archiveBytes),
              disk: formatDownloadBytes(engine.installedBytes),
            })}
            {engine.portable ? ` · ${t($ => $.settings.usenet.portable)}` : ''}
          </p>
        )}
      </div>

      {/* Engine Install / Maintenance Actions (always accessible on Engine page) */}
      {engine && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {engine.state !== 'ready' && (
            <button
              type="button"
              disabled={busy}
              className="app-button app-button-primary px-3 py-1.5 text-xs disabled:opacity-60"
              onClick={() => manage(engine.state === 'missing' ? 'install' : 'repair')}
            >
              {isInstallingEngine ? (
                <RefreshCw size={13} className="animate-spin" aria-hidden="true" />
              ) : engine.state === 'missing' ? (
                <Download size={13} aria-hidden="true" />
              ) : (
                <Wrench size={13} aria-hidden="true" />
              )}
              <span>{engine.state === 'missing' ? t($ => $.settings.usenet.install) : t($ => $.settings.usenet.repair)}</span>
            </button>
          )}
          {engine.update && (
            <button
              type="button"
              disabled={busy}
              className="app-button app-button-primary px-3 py-1.5 text-xs disabled:opacity-60"
              onClick={() => manage('update')}
            >
              <ArrowUpCircle size={13} aria-hidden="true" />
              <span>
                {t($ => $.settings.usenet.update, {
                  version: engine.update[0],
                  size: formatDownloadBytes(engine.update[1]),
                })}
              </span>
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            className="app-button px-2.5 py-1.5 text-xs disabled:opacity-60"
            onClick={() => manage('offline')}
          >
            <FolderArchive size={13} aria-hidden="true" />
            <span>{t($ => $.settings.usenet.offline)}</span>
          </button>
          <button
            type="button"
            disabled={busy}
            className="app-button px-2.5 py-1.5 text-xs disabled:opacity-60"
            onClick={() => manage('check')}
          >
            <RefreshCw size={13} className={isCheckingUpdates ? 'animate-spin' : ''} aria-hidden="true" />
            <span>{t($ => $.settings.usenet.check)}</span>
          </button>
          {configuration && !configuration.enabled && engine.state !== 'missing' && (
            <button
              type="button"
              disabled={busy}
              className="app-button px-2.5 py-1.5 text-xs text-red-400 hover:border-red-500/40 disabled:opacity-60 ms-auto"
              onClick={() => manage('remove')}
            >
              <Trash2 size={13} aria-hidden="true" />
              <span>{t($ => $.settings.usenet.remove)}</span>
            </button>
          )}
        </div>
      )}

      {/* Expanded Configuration Panel */}
      {configuration && expanded && (
        <fieldset disabled={busy} className="min-w-0 border-t border-border-modal/60 pt-3.5 space-y-4">
          {/* Segmented Mode Selector */}
          <div
            role="group"
            aria-label={t($ => $.settings.usenet.title)}
            className="inline-flex rounded-lg border border-border-modal bg-bg-input/80 p-0.5 gap-0.5"
          >
            <button
              type="button"
              aria-pressed={!external}
              onClick={() => {
                if (!external) return;
                setExternal(false);
                setRemotePassword('');
                setError('');
                setNotice('');
                if (!engine) {
                  manage('status');
                } else {
                  probeEngineStatus();
                }
              }}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                !external
                  ? 'bg-accent text-accent-foreground shadow-xs'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              <Cpu size={13} aria-hidden="true" />
              <span>{t($ => $.settings.usenet.local)}</span>
            </button>
            <button
              type="button"
              aria-pressed={external}
              onClick={() => {
                setExternal(true);
                setPassword('');
                setError('');
                setNotice('');
              }}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                external
                  ? 'bg-accent text-accent-foreground shadow-xs'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              <Globe size={13} aria-hidden="true" />
              <span>{t($ => $.settings.usenet.external)}</span>
            </button>
          </div>

          {external ? (
            <form
              onSubmit={submitRemote}
              aria-busy={busy}
              className="rounded-lg border border-border-modal/60 bg-bg-modal/40 p-3.5 space-y-3.5"
            >
              <div className="rounded-md border border-border-modal/50 bg-bg-input/50 px-3 py-2 text-xs text-text-muted flex items-start gap-2">
                <Info size={14} className="text-accent shrink-0 mt-0.5" aria-hidden="true" />
                <span className="leading-snug">{t($ => $.settings.usenet.remoteHint)}</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1 sm:col-span-2">
                  <span className="block text-xs font-medium text-text-secondary">
                    {t($ => $.settings.usenet.address)}
                  </span>
                  <input
                    className={INPUT_CLASS}
                    dir="ltr"
                    type="url"
                    required
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={server}
                    onChange={event => {
                      setServer(event.target.value);
                      setRemotePassword('');
                      setNotice('');
                    }}
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-xs font-medium text-text-secondary">
                    {t($ => $.settings.usenet.username)}
                  </span>
                  <input
                    className={INPUT_CLASS}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={remoteUser}
                    onChange={event => {
                      setRemoteUser(event.target.value);
                      setRemotePassword('');
                    }}
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-xs font-medium text-text-secondary">
                    {t($ => $.settings.usenet.password)}
                  </span>
                  <input
                    className={INPUT_CLASS}
                    type="password"
                    autoComplete="new-password"
                    placeholder={usingSavedRemotePassword ? '••••••••' : undefined}
                    value={remotePassword}
                    onChange={event => setRemotePassword(event.target.value)}
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-border-modal/50">
                <div className="flex flex-wrap items-center gap-2">
                  {hasStoredRemoteCredential && (
                    <button
                      type="button"
                      className="app-button px-2.5 py-1.5 text-xs text-text-secondary"
                      onClick={() => manage('forgetRemotePassword')}
                    >
                      <KeyRound size={12} aria-hidden="true" />
                      <span>{t($ => $.settings.usenet.forget)}</span>
                    </button>
                  )}
                  {(saved?.remoteServer || hasStoredRemoteCredential) && (
                    <button
                      type="button"
                      className="app-button px-2.5 py-1.5 text-xs text-text-secondary"
                      onClick={() => manage('resetRemoteServer')}
                    >
                      <RotateCcw size={12} aria-hidden="true" />
                      <span>{t($ => $.settings.usenet.resetRemote)}</span>
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 ms-auto">
                  <button
                    type="button"
                    className="app-button px-3 py-1.5 text-xs"
                    onClick={() => remote(false)}
                  >
                    <Plug size={13} aria-hidden="true" />
                    <span>{t($ => $.settings.usenet.test)}</span>
                  </button>
                  <button
                    type="submit"
                    className="app-button px-3 py-1.5 text-xs"
                  >
                    <Check size={13} aria-hidden="true" />
                    <span>{t($ => $.settings.usenet.saveRemote)}</span>
                  </button>
                  <button
                    type="button"
                    className="app-button app-button-primary px-3.5 py-1.5 text-xs"
                    onClick={() => remote(true)}
                  >
                    <Send size={13} aria-hidden="true" />
                    <span>{t($ => $.settings.usenet.send)}</span>
                  </button>
                </div>
              </div>
            </form>
          ) : (
            <form
              onSubmit={submit}
              aria-busy={busy}
              className="rounded-lg border border-border-modal/60 bg-bg-modal/40 p-3.5 space-y-3.5"
            >
              <div className="grid grid-cols-1 sm:grid-cols-6 gap-3">
                <label className="space-y-1 sm:col-span-4">
                  <span className="block text-xs font-medium text-text-secondary">
                    {t($ => $.settings.usenet.host)}
                  </span>
                  <input
                    className={INPUT_CLASS}
                    dir="ltr"
                    required
                    autoComplete="off"
                    value={configuration.host}
                    onChange={event => {
                      setPassword('');
                      setConfiguration({ ...configuration, host: event.target.value });
                    }}
                  />
                </label>

                <label className="space-y-1 sm:col-span-2">
                  <span className="block text-xs font-medium text-text-secondary">
                    {t($ => $.settings.usenet.port)}
                  </span>
                  <input
                    className={INPUT_CLASS}
                    dir="ltr"
                    type="number"
                    min={1}
                    max={65535}
                    required
                    value={configuration.port || ''}
                    onChange={event => {
                      setPassword('');
                      setConfiguration({ ...configuration, port: Number(event.target.value) });
                    }}
                  />
                </label>

                <label className="space-y-1 sm:col-span-3">
                  <span className="block text-xs font-medium text-text-secondary">
                    {t($ => $.settings.usenet.username)}
                  </span>
                  <input
                    className={INPUT_CLASS}
                    autoComplete="off"
                    value={configuration.username}
                    onChange={event => {
                      setPassword('');
                      setConfiguration({ ...configuration, username: event.target.value });
                    }}
                  />
                </label>

                <label className="space-y-1 sm:col-span-3">
                  <span className="block text-xs font-medium text-text-secondary">
                    {t($ => $.settings.usenet.password)}
                  </span>
                  <input
                    className={INPUT_CLASS}
                    type="password"
                    autoComplete="new-password"
                    placeholder={usingSavedLocalPassword ? '••••••••' : undefined}
                    value={password}
                    onChange={event => setPassword(event.target.value)}
                  />
                </label>

                <label className="space-y-1 sm:col-span-2">
                  <span className="block text-xs font-medium text-text-secondary">
                    {t($ => $.settings.usenet.connections)}
                  </span>
                  <input
                    className={INPUT_CLASS}
                    dir="ltr"
                    type="number"
                    min={1}
                    max={32}
                    required
                    value={configuration.connections || ''}
                    onChange={event => setConfiguration({ ...configuration, connections: Number(event.target.value) })}
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-border-modal/50">
                <div className="flex flex-wrap items-center gap-2">
                  {!configuration.enabled && hasStoredLocalCredential && (
                    <button
                      type="button"
                      className="app-button px-2.5 py-1.5 text-xs text-text-secondary"
                      onClick={() => manage('forgetPassword')}
                    >
                      <KeyRound size={12} aria-hidden="true" />
                      <span>{t($ => $.settings.usenet.forget)}</span>
                    </button>
                  )}
                  {!configuration.enabled && (saved?.host || hasStoredLocalCredential) && (
                    <button
                      type="button"
                      className="app-button px-2.5 py-1.5 text-xs text-text-secondary"
                      onClick={() => manage('resetProvider')}
                    >
                      <RotateCcw size={12} aria-hidden="true" />
                      <span>{t($ => $.settings.usenet.reset)}</span>
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 ms-auto">
                  {configuration.enabled && (
                    <button
                      className="app-button px-3 py-1.5 text-xs"
                      type="button"
                      onClick={() => void save(false)}
                    >
                      <PowerOff size={13} aria-hidden="true" />
                      <span>{t($ => $.settings.usenet.disable)}</span>
                    </button>
                  )}
                  <button
                    className="app-button app-button-primary px-3.5 py-1.5 text-xs disabled:opacity-50"
                    type="submit"
                    disabled={engine?.state !== 'ready'}
                  >
                    <Check size={13} aria-hidden="true" />
                    <span>{t($ => $.settings.usenet.enable)}</span>
                  </button>
                </div>
              </div>
            </form>
          )}
        </fieldset>
      )}

      {/* Feedback Banners */}
      {busy && (
        <div
          role="status"
          className="rounded-lg border border-accent/30 bg-accent/10 px-3 py-2 text-xs text-text-primary flex items-center gap-2"
        >
          <RefreshCw size={13} className="animate-spin text-accent shrink-0" aria-hidden="true" />
          <span>{t($ => $.settings.usenet.saving)}</span>
        </div>
      )}
      {notice && !busy && (
        <div
          role="status"
          className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-500 flex items-center gap-2"
        >
          <CheckCircle2 size={14} className="shrink-0" aria-hidden="true" />
          <span>{notice}</span>
        </div>
      )}
      {(error || statusError) && (
        <div
          role="alert"
          className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400 flex items-start gap-2"
        >
          <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
          <span className="leading-snug">{error || statusError}</span>
        </div>
      )}
      {loadError && (
        <div
          role="alert"
          className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400 flex items-start gap-2"
        >
          <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
          <span className="leading-snug">{t($ => $.settings.usenet.loadError)}</span>
        </div>
      )}
    </section>
  );
}
