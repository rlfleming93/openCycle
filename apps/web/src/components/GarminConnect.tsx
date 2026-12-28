import { useEffect, useState } from 'react';

import type { GarminLoginStatus } from '@opencycle/shared';

import {
  disconnectGarmin,
  getGarminLogin,
  startGarminLogin,
  testGarminLogin,
  uploadPendingGarmin,
} from '../lib/api.js';

interface GarminConnectProps {
  riderId: string;
  onStatusChange?: (status: GarminLoginStatus) => void;
}

function formatExpiry(ts: number | null | undefined): string | null {
  if (ts === null || ts === undefined) return null;
  const days = Math.ceil((ts - Date.now()) / 86_400_000);
  const dateLabel = new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  if (days <= 0) return `Expired ${dateLabel}`;
  if (days === 1) return `Auto-renews · expires tomorrow`;
  return `Auto-renews · valid through ${dateLabel} (${days}d)`;
}

export default function GarminConnect({ riderId, onStatusChange }: GarminConnectProps) {
  const [status, setStatus] = useState<GarminLoginStatus | null>(null);
  const [checking, setChecking] = useState(true);
  const [starting, setStarting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [uploadingPending, setUploadingPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const polling = status?.state === 'installing' || status?.state === 'running';

  useEffect(() => {
    let cancelled = false;

    async function refresh() {
      try {
        const next = await getGarminLogin(riderId);
        if (!cancelled) {
          setStatus(next);
          onStatusChange?.(next);
          setRequestError(null);
        }
      } catch (error) {
        if (!cancelled) setRequestError(error instanceof Error ? error.message : String(error));
      } finally {
        if (!cancelled) setChecking(false);
      }
    }

    void refresh();
    if (!polling) {
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setInterval(() => void refresh(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [polling, riderId, onStatusChange]);

  async function beginLogin() {
    setStarting(true);
    setRequestError(null);
    setNotice(null);
    try {
      const result = await startGarminLogin(riderId);
      setStatus((prev) => ({ ...(prev ?? { hasLogin: false }), hasLogin: false, state: result.state }));
    } catch (error) {
      const conflict =
        typeof error === 'object' && error !== null && 'status' in error && error.status === 409;
      if (conflict) {
        try {
          const fresh = await getGarminLogin(riderId);
          setStatus(fresh);
          onStatusChange?.(fresh);
        } catch (refreshError) {
          setRequestError(refreshError instanceof Error ? refreshError.message : String(refreshError));
        }
      } else {
        setRequestError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setStarting(false);
      setChecking(false);
    }
  }

  async function handleTest() {
    setTesting(true);
    setRequestError(null);
    setNotice(null);
    try {
      const fresh = await testGarminLogin(riderId);
      setStatus(fresh);
      onStatusChange?.(fresh);
      setNotice(fresh.accountName ? `Verified as ${fresh.accountName}` : 'Connection verified');
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : String(error));
      try {
        const fresh = await getGarminLogin(riderId);
        setStatus(fresh);
        onStatusChange?.(fresh);
      } catch {
        // keep error
      }
    } finally {
      setTesting(false);
    }
  }

  async function handleDisconnect() {
    if (!window.confirm('Disconnect this rider from Garmin Connect? Saved rides stay intact.')) return;
    setDisconnecting(true);
    setRequestError(null);
    setNotice(null);
    try {
      await disconnectGarmin(riderId);
      const fresh = await getGarminLogin(riderId);
      setStatus(fresh);
      onStatusChange?.(fresh);
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : String(error));
    } finally {
      setDisconnecting(false);
    }
  }

  async function handleUploadPending() {
    setUploadingPending(true);
    setRequestError(null);
    setNotice(null);
    try {
      const { queued } = await uploadPendingGarmin(riderId);
      setNotice(queued > 0 ? `Queued ${queued} pending ${queued === 1 ? 'ride' : 'rides'} for upload` : 'No pending rides to upload');
      const fresh = await getGarminLogin(riderId);
      setStatus(fresh);
      onStatusChange?.(fresh);
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : String(error));
    } finally {
      setUploadingPending(false);
    }
  }

  if (polling) {
    return (
      <div aria-live="polite" className="rounded-[10px] border border-under/35 bg-under/10 px-3 py-2.5 text-sm text-under">
        <p className="flex items-start gap-2 font-medium">
          <span aria-hidden="true" className="mt-1.5 h-2 w-2 shrink-0 animate-pulse rounded-full bg-under" />
          {status?.state === 'installing'
            ? 'Installing Chrome for Garmin sign-in…'
            : 'Finish signing in in the Chrome window that opened…'}
        </p>
        <p className="mt-1 pl-4 text-xs text-under/80">
          Sign in with this rider's own Garmin account. The window closes automatically once accepted.
        </p>
      </div>
    );
  }

  const error = status?.state === 'failed' ? (status.error ?? 'Garmin login failed.') : requestError;
  const health = status?.health ?? (status?.hasLogin ? 'connected' : 'missing');
  const pendingUploads = status?.pendingUploads ?? 0;
  const expiryText = formatExpiry(status?.refreshExpiresAt);
  const cooldownMins =
    status?.rateLimitedUntil != null && status.rateLimitedUntil > Date.now()
      ? Math.ceil((status.rateLimitedUntil - Date.now()) / 60_000)
      : null;

  if (checking) return <p className="text-sm text-dim">Checking Garmin…</p>;

  return (
    <div className="space-y-2.5">
      {health === 'connected' || health === 'expiring' ? (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className={`flex items-center gap-2 text-sm font-medium ${health === 'expiring' ? 'text-over' : 'text-on'}`}>
              <span
                aria-hidden="true"
                className={`h-2 w-2 rounded-full ${health === 'expiring' ? 'bg-over' : 'bg-on shadow-[0_0_6px_rgb(94_230_168/0.65)]'}`}
              />
              {status?.accountName ? `Garmin · ${status.accountName}` : 'Garmin connected'}
            </span>
            <div className="flex items-center gap-2 text-xs">
              <button
                type="button"
                disabled={testing || cooldownMins !== null}
                onClick={() => void handleTest()}
                className="rounded-[6px] border border-line px-2 py-0.5 text-dim hover:bg-ink/10 hover:text-ink disabled:opacity-40"
              >
                {testing ? 'Checking…' : 'Verify'}
              </button>
              <button
                type="button"
                disabled={starting}
                onClick={() => void beginLogin()}
                className="rounded-[6px] border border-line px-2 py-0.5 text-dim hover:bg-ink/10 hover:text-ink disabled:opacity-40"
              >
                {starting ? 'Starting…' : 'Reconnect'}
              </button>
              <button
                type="button"
                disabled={disconnecting}
                onClick={() => void handleDisconnect()}
                className="text-dim hover:text-danger disabled:opacity-40"
                title="Disconnect Garmin"
              >
                Disconnect
              </button>
            </div>
          </div>
          {expiryText !== null && <p className="text-xs text-dim">{expiryText}</p>}
          {pendingUploads > 0 && (
            <div className="flex items-center justify-between gap-2 rounded-[8px] border border-over/35 bg-over/10 px-2.5 py-1.5 text-xs text-over">
              <span>
                {pendingUploads} unuploaded {pendingUploads === 1 ? 'ride' : 'rides'} ready
              </span>
              <button
                type="button"
                disabled={uploadingPending || cooldownMins !== null}
                onClick={() => void handleUploadPending()}
                className="rounded-[6px] bg-over px-2.5 py-1 font-medium text-void hover:bg-over/85 disabled:opacity-40"
              >
                {uploadingPending ? 'Queuing…' : 'Upload now'}
              </button>
            </div>
          )}
        </div>
      ) : health === 'expired' ? (
        <div className="rounded-[10px] border border-danger/40 bg-danger/10 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 text-sm font-medium text-danger">
              <span aria-hidden="true" className="h-2 w-2 rounded-full bg-danger" />
              Garmin login expired
            </span>
            <button
              type="button"
              disabled={starting}
              onClick={() => void beginLogin()}
              className="rounded-[8px] bg-danger px-3 py-1 text-xs font-semibold text-void hover:bg-danger/85 disabled:opacity-50"
            >
              {starting ? 'Opening…' : 'Reconnect Garmin'}
            </button>
          </div>
          <p className="mt-1 text-xs text-danger/85">
            {expiryText ? `${expiryText}.` : 'Saved token lapsed.'} Sign in once in Chrome — auto-keepalive will keep it fresh from there.
          </p>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-line bg-deep/70 p-3">
          <div>
            <p className="text-sm font-medium text-ink">Garmin not connected</p>
            <p className="text-xs text-dim">
              {pendingUploads > 0
                ? `${pendingUploads} finished ${pendingUploads === 1 ? 'ride' : 'rides'} waiting to upload`
                : 'Sign in once to auto-upload finished rides.'}
            </p>
          </div>
          <button
            type="button"
            disabled={starting}
            onClick={() => void beginLogin()}
            className="rounded-[8px] border border-on/45 bg-on/12 px-3 py-1.5 text-sm font-medium text-on hover:bg-on/20 disabled:opacity-50"
          >
            {starting ? 'Opening…' : 'Connect Garmin'}
          </button>
        </div>
      )}

      {cooldownMins !== null && (
        <p className="text-xs text-over">Garmin rate-limit cooldown: pausing requests for ~{cooldownMins} min.</p>
      )}
      {notice !== null && <p className="text-xs text-on">{notice}</p>}
      {error !== null && (
        <p aria-live="polite" className="text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
