import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invokeCommand as invoke } from '../../ipc';
import { shouldApplyTorrentNetworkInputResult } from '../../utils/torrentNetworkInput';

export type TorrentNetworkTextField =
  | 'torrentListenPort'
  | 'torrentDhtListenPort'
  | 'torrentExternalIp'
  | 'torrentDhtEntryPoint'
  | 'torrentDhtEntryPoint6'
  | 'torrentDhtListenAddr6'
  | 'torrentLpdInterface'
  | 'torrentPeerIdPrefix'
  | 'torrentPeerAgent'
  | 'torrentBindAddress'
  | 'aria2DiskCache';

export const TorrentNetworkTextInput = ({
  field,
  value,
  label,
  description,
  placeholder,
  onCommit,
  onError,
  maxLength,
  className = 'app-control settings-network-input'
}: {
  field: TorrentNetworkTextField;
  value: string;
  label: string;
  description: string;
  placeholder?: string;
  onCommit: (value: string) => boolean | void;
  onError: (error: unknown) => void;
  maxLength?: number;
  className?: string;
}) => {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(value);
  const commitId = useRef(0);
  const editId = useRef(0);

  useEffect(() => {
    editId.current += 1;
    setDraft(value);
  }, [value]);

  const commit = async () => {
    const requestId = ++commitId.current;
    const editRequestId = editId.current;
    try {
      const normalized = await invoke('canonicalize_torrent_network_setting', {
        field,
        value: draft
      });
      if (!shouldApplyTorrentNetworkInputResult(
        requestId,
        commitId.current,
        editRequestId,
        editId.current
      )) return;
      if (onCommit(normalized) === false) {
        setDraft(value);
        onError(new Error(t($ => $.settings.network.torrentNetworkConflict)));
        return;
      }
      setDraft(normalized);
    } catch (error) {
      if (!shouldApplyTorrentNetworkInputResult(
        requestId,
        commitId.current,
        editRequestId,
        editId.current
      )) return;
      setDraft(value);
      onError(error);
    }
  };

  return (
    <div className="mac-settings-row settings-network-row">
      <div className="settings-row-label">
        <span>{label}</span>
        <small>{description}</small>
      </div>
      <input
        type="text"
        dir="ltr"
        value={draft}
        onChange={(event) => {
          editId.current += 1;
          setDraft(event.target.value);
        }}
        onBlur={() => { void commit(); }}
        placeholder={placeholder}
        maxLength={maxLength}
        className={className}
        aria-label={label}
      />
    </div>
  );
};
