import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Copy, ShieldCheck, XCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { writeText as writeClipboardText } from '@tauri-apps/plugin-clipboard-manager';
import { invokeCommand as invoke, type ChecksumVerificationResult } from '../ipc';

interface ChecksumVerifierPanelProps {
  downloadId: string;
  destination: string;
  filename: string;
  initialChecksum?: string | null;
}

const ALGORITHMS = ['SHA-256', 'SHA-512', 'SHA-384', 'SHA-1', 'MD5'] as const;

const HEX_LEN_TO_ALGORITHM: Record<number, (typeof ALGORITHMS)[number]> = {
  32: 'MD5',
  40: 'SHA-1',
  64: 'SHA-256',
  96: 'SHA-384',
  128: 'SHA-512',
};

function matchAlgorithmToken(raw: string): (typeof ALGORITHMS)[number] | undefined {
  const token = raw.trim().toUpperCase();
  return ALGORITHMS.find(item => item === token || item.replace('-', '') === token);
}

function detectAlgorithmFromInput(raw: string): (typeof ALGORITHMS)[number] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const matched = matchAlgorithmToken(trimmed.slice(0, colonIdx));
    if (matched) return matched;
  }
  const eqIdx = trimmed.indexOf('=');
  if (eqIdx > 0) {
    const lhs = trimmed.slice(0, eqIdx).trim();
    const lhsToken = lhs.split(/[\s(]+/)[0] || '';
    const matched = matchAlgorithmToken(lhsToken);
    if (matched) return matched;
  }
  const firstToken = trimmed.replace(/^\\/, '').split(/\s+/)[0] || '';
  if (/^[0-9a-f]+$/i.test(firstToken) && HEX_LEN_TO_ALGORITHM[firstToken.length]) {
    return HEX_LEN_TO_ALGORITHM[firstToken.length];
  }
  return undefined;
}

export function parseInitialChecksum(raw?: string | null): { algorithm: string; digest: string } {
  if (!raw || !raw.trim()) return { algorithm: 'SHA-256', digest: '' };
  const trimmed = raw.trim();
  const eqIdx = trimmed.indexOf('=');
  if (eqIdx > 0) {
    const lhsFirst = trimmed.slice(0, eqIdx).trim().split(/\s+/)[0] || '';
    const matched = matchAlgorithmToken(lhsFirst);
    if (matched) {
      const digest = trimmed.slice(eqIdx + 1).trim().split(/\s+/)[0] || '';
      return { algorithm: matched, digest };
    }
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const matched = matchAlgorithmToken(trimmed.slice(0, colonIdx));
    if (matched) {
      const digest = trimmed.slice(colonIdx + 1).trim().split(/\s+/)[0] || '';
      return { algorithm: matched, digest };
    }
  }
  const firstToken = trimmed.split(/\s+/)[0] || trimmed;
  if (/^[0-9a-f]+$/i.test(firstToken) && HEX_LEN_TO_ALGORITHM[firstToken.length]) {
    return { algorithm: HEX_LEN_TO_ALGORITHM[firstToken.length], digest: firstToken };
  }
  return { algorithm: 'SHA-256', digest: trimmed };
}

export const ChecksumVerifierPanel: React.FC<ChecksumVerifierPanelProps> = ({
  downloadId,
  destination,
  filename,
  initialChecksum,
}) => {
  const { t } = useTranslation();
  const initial = parseInitialChecksum(initialChecksum);
  const [algorithm, setAlgorithm] = useState<string>(initial.algorithm);
  const [expected, setExpected] = useState<string>(initial.digest);
  const [computing, setComputing] = useState(false);
  const [result, setResult] = useState<ChecksumVerificationResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const requestIdRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    requestIdRef.current += 1;
    const parsed = parseInitialChecksum(initialChecksum);
    setAlgorithm(parsed.algorithm);
    setExpected(parsed.digest);
    setComputing(false);
    setResult(null);
    setError(null);
  }, [downloadId, destination, filename, initialChecksum]);

  useEffect(() => () => {
    requestIdRef.current += 1;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  const handleCompute = async () => {
    const requestId = ++requestIdRef.current;
    setComputing(true);
    setError(null);
    setCopied(false);
    try {
      const next = await invoke('compute_download_checksum', {
        downloadId,
        destination,
        filename,
        algorithm,
        expectedDigest: expected.trim() ? expected.trim() : null,
      });
      if (requestIdRef.current !== requestId) return;
      setResult(next);
    } catch (cause) {
      if (requestIdRef.current !== requestId) return;
      setResult(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (requestIdRef.current === requestId) {
        setComputing(false);
      }
    }
  };

  const handleCopyDigest = async () => {
    if (!result?.actualDigest) return;
    try {
      await writeClipboardText(result.actualDigest);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      // Clipboard error ignored
    }
  };

  return (
    <div className="rounded-lg border border-border-modal bg-bg-input/30 p-3 text-xs space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-text-primary">
          <ShieldCheck size={14} className="text-accent" aria-hidden="true" />
          <span>{t($ => $.properties.checksumVerifyTitle)}</span>
        </div>
        <span className="text-[11px] text-text-muted">{t($ => $.properties.checksumVerifyDescription)}</span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          value={algorithm}
          onChange={event => {
            setAlgorithm(event.target.value);
            setResult(null);
          }}
          disabled={computing}
          aria-label={t($ => $.properties.checksumAlgorithm)}
          className="app-control w-28 text-xs"
        >
          {ALGORITHMS.map(algo => (
            <option key={algo} value={algo}>{algo}</option>
          ))}
        </select>

        <input
          type="text"
          dir="ltr"
          value={expected}
          onChange={event => {
            const nextValue = event.target.value;
            setExpected(nextValue);
            setResult(null);
            setError(null);
            const detected = detectAlgorithmFromInput(nextValue);
            if (detected) setAlgorithm(detected);
          }}
          disabled={computing}
          placeholder={t($ => $.properties.checksumExpectedPlaceholder)}
          aria-label={t($ => $.properties.checksumExpectedPlaceholder)}
          className="app-control min-w-[200px] flex-1 font-mono text-xs"
        />

        <button
          type="button"
          disabled={computing}
          onClick={() => void handleCompute()}
          className="app-button app-button-primary px-3 py-1.5 text-xs"
        >
          {computing ? t($ => $.properties.checksumComputing) : t($ => $.properties.checksumCompute)}
        </button>
      </div>

      {error && (
        <p className="text-[11px] text-red-400 break-words" role="alert">
          {error}
        </p>
      )}

      {result && (
        <div className="space-y-1.5 rounded-md border border-border-color bg-bg-input/50 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className={`inline-flex items-center gap-1.5 font-medium ${
              result.matches === true
                ? 'text-emerald-500'
                : result.matches === false
                  ? 'text-red-400'
                  : 'text-text-primary'
            }`}>
              {result.matches === true && <CheckCircle2 size={13} aria-hidden="true" />}
              {result.matches === false && <XCircle size={13} aria-hidden="true" />}
              <span>
                {result.matches === true
                  ? t($ => $.properties.checksumMatch)
                  : result.matches === false
                    ? t($ => $.properties.checksumMismatch)
                    : t($ => $.properties.checksumComputed)}
              </span>
            </span>
            <button
              type="button"
              onClick={() => void handleCopyDigest()}
              className="app-button inline-flex items-center gap-1 px-2 py-0.5 text-[11px]"
            >
              <Copy size={11} aria-hidden="true" />
              <span>{copied ? t($ => $.logs.copied) : result.algorithm}</span>
            </button>
          </div>
          <p className="font-mono text-[11px] break-all text-text-secondary select-all" dir="ltr">
            {result.actualDigest}
          </p>
        </div>
      )}
    </div>
  );
};
