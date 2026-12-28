import { useEffect, useState } from 'react';

import type { DeviceInfo, RiderProfile } from '@opencycle/shared';

import { assignDevice, forgetDevice, labelDevice, listDevices, listProfiles } from '../lib/api.js';
import { useAppStore } from '../store.js';

type ListedDevice = DeviceInfo & { riderId?: string };

const STATUS_STYLES: Record<string, string> = {
  connecting: 'border-under/40 bg-under/10 text-under',
  connected: 'border-on/40 bg-on/10 text-on',
  controlAcquired: 'border-on/50 bg-on/15 text-on',
  controlLost: 'border-danger/40 bg-danger/10 text-danger',
  disconnected: 'border-danger/40 bg-danger/10 text-danger',
  error: 'border-danger/40 bg-danger/10 text-danger',
};

const UNKNOWN_STATUS = 'border-line bg-deep text-dim';

const selectClass =
  'rounded-[8px] border border-line bg-deep px-2.5 py-1.5 text-sm text-ink focus:border-on focus:outline-none disabled:opacity-50';

function relativeTime(lastSeen: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - lastSeen) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

function shortId(id: string): string {
  return id.length <= 12 ? id : `${id.slice(0, 12)}…`;
}

export default function DevicesPage() {
  const [devices, setDevices] = useState<ListedDevice[] | null>(null);
  const [profiles, setProfiles] = useState<RiderProfile[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const deviceStatus = useAppStore((s) => s.deviceStatus);
  const deviceStatusMessage = useAppStore((s) => s.deviceStatusMessage);
  const deviceSamples = useAppStore((s) => s.deviceSamples);

  useEffect(() => {
    let cancelled = false;
    async function poll() {
      try {
        const nextDevices = await listDevices();
        if (!cancelled) {
          setDevices(nextDevices);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    }
    void poll();
    const pollId = setInterval(() => void poll(), 3000);
    const tickId = setInterval(() => setNow(Date.now()), 1000);
    void listProfiles()
      .then((ps) => {
        if (!cancelled) setProfiles(ps);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
      clearInterval(pollId);
      clearInterval(tickId);
    };
  }, []);

  async function handleAssign(device: ListedDevice, riderId: string | null) {
    setBusyId(device.id);
    setError(null);
    try {
      const updated = await assignDevice(device.id, riderId);
      setDevices((ds) => (ds === null ? ds : ds.map((d) => (d.id === device.id ? updated : d))));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleRename(device: ListedDevice) {
    const input = window.prompt('Device label (empty restores the advertised name)', device.name);
    if (input === null) return;
    setBusyId(device.id);
    setError(null);
    try {
      const updated = await labelDevice(device.id, input.trim() === '' ? null : input.trim());
      setDevices((ds) => (ds === null ? ds : ds.map((d) => (d.id === device.id ? updated : d))));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleForget(device: ListedDevice) {
    if (!window.confirm(`Forget device "${device.name}"? It will reappear when it advertises again.`)) return;
    setBusyId(device.id);
    setError(null);
    try {
      await forgetDevice(device.id);
      setDevices((ds) => (ds === null ? ds : ds.filter((d) => d.id !== device.id)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  function deviceCard(device: ListedDevice) {
    const status = deviceStatus[device.id];
    const message = deviceStatusMessage[device.id];
    const sample = deviceSamples[device.id];
    const sampleFresh = sample !== undefined && now - sample.ts < 8000;
    const showGarminPairingHint =
      device.kind === 'hrm' && (message?.toLowerCase().includes('pairing') === true || status === 'error');
    const fresh = now - device.lastSeen < 5000;
    const connected = status === 'connected' || status === 'controlAcquired';

    return (
      <div
        key={device.id}
        className={`oc-card rounded-[16px] p-5 transition-colors ${
          fresh || connected ? 'border-on/45 ring-1 ring-on/25' : ''
        }`}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span
                aria-hidden="true"
                className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                  connected
                    ? 'bg-on shadow-[0_0_8px_rgb(94_230_168/0.7)]'
                    : fresh
                      ? 'animate-pulse bg-on/80'
                      : 'bg-dim/40'
                }`}
              />
              <h3 className="truncate font-display text-xl font-semibold uppercase tracking-[0.05em] text-ink">
                {device.name === '' ? 'Unnamed device' : device.name}
              </h3>
              <span
                className={`shrink-0 rounded-full border px-2 py-0.5 text-xs ${
                  status === undefined ? UNKNOWN_STATUS : (STATUS_STYLES[status] ?? UNKNOWN_STATUS)
                }`}
              >
                {status === 'controlAcquired' ? 'ERG Ready' : (status ?? 'Standby')}
              </span>
            </div>
            {message !== undefined && <p className="mt-1 text-xs text-dim">{message}</p>}
            {showGarminPairingHint && (
              <p className="mt-1 text-xs text-under">Garmin strap: hold its button 4 s to enter pairing mode.</p>
            )}
            <p className="mt-1 font-mono text-xs text-dim/80">{shortId(device.id)}</p>
          </div>
          <div className="shrink-0 text-right text-xs">
            <p className={fresh ? 'font-medium text-on' : 'text-dim'}>{fresh ? 'Advertising' : 'Last seen'}</p>
            <p className="tabular-nums text-dim">{relativeTime(device.lastSeen, now)}</p>
          </div>
        </div>

        {/* Live telemetry readout when pedaling or wearing strap */}
        {sampleFresh && (sample.powerW !== undefined || sample.cadenceRpm !== undefined || sample.hrBpm !== undefined) && (
          <div className="mt-3 flex flex-wrap gap-2">
            {sample.powerW !== undefined && (
              <span className="rounded-[8px] border border-on/35 bg-on/10 px-2.5 py-1 font-mono text-sm font-semibold text-on tabular-nums">
                {Math.round(sample.powerW)} W
              </span>
            )}
            {sample.cadenceRpm !== undefined && (
              <span className="rounded-[8px] border border-under/35 bg-under/10 px-2.5 py-1 font-mono text-sm text-under tabular-nums">
                {Math.round(sample.cadenceRpm)} rpm
              </span>
            )}
            {sample.hrBpm !== undefined && (
              <span className="rounded-[8px] border border-danger/35 bg-danger/10 px-2.5 py-1 font-mono text-sm font-semibold text-danger tabular-nums">
                {Math.round(sample.hrBpm)} bpm
              </span>
            )}
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-line/70 pt-3.5">
          <label className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-dim">
            Rider
            <select
              className={selectClass}
              value={device.riderId ?? ''}
              disabled={busyId === device.id}
              onChange={(e) => void handleAssign(device, e.target.value === '' ? null : e.target.value)}
            >
              <option value="">Unassigned</option>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <div className="ml-auto flex items-center gap-2">
            <button
              onClick={() => void handleRename(device)}
              disabled={busyId === device.id}
              className="rounded-[8px] border border-line bg-deep/70 px-2.5 py-1 text-xs text-ink/90 hover:bg-ink/10 disabled:opacity-50"
            >
              Rename
            </button>
            <button
              onClick={() => void handleForget(device)}
              disabled={busyId === device.id}
              className="rounded-[8px] border border-line bg-deep/70 px-2.5 py-1 text-xs text-dim hover:border-danger/40 hover:text-danger disabled:opacity-50"
            >
              Forget
            </button>
          </div>
        </div>
      </div>
    );
  }

  const trainers = (devices ?? []).filter((d) => d.kind === 'trainer');
  const hrms = (devices ?? []).filter((d) => d.kind === 'hrm');

  return (
    <div className="mx-auto max-w-6xl animate-page-in px-6 py-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-4xl font-bold uppercase tracking-[0.06em] text-ink">Devices</h1>
          <p className="mt-1 text-sm text-dim">
            Bluetooth trainers and heart-rate straps. Pedal or put on a strap to confirm live power and HR.
          </p>
        </div>
        <div className="flex items-center gap-2 rounded-full border border-line bg-deep/80 px-3 py-1 text-xs text-dim">
          <span aria-hidden="true" className="h-2 w-2 animate-pulse rounded-full bg-on" />
          Scanning BLE
        </div>
      </div>

      {error !== null && (
        <p className="mt-4 rounded-[10px] border border-danger/40 bg-danger/10 px-4 py-2.5 text-sm text-danger">
          {error}
        </p>
      )}

      {devices === null && <p className="mt-6 text-dim">Scanning for devices…</p>}

      {devices !== null && (
        <div className="mt-6 space-y-8">
          {[
            { title: 'Smart Trainers', list: trainers },
            { title: 'Heart Rate Straps', list: hrms },
          ].map((section) => (
            <section key={section.title}>
              <h2 className="mb-3 font-display text-sm font-semibold uppercase tracking-[0.1em] text-dim">
                {section.title} <span className="text-dim/60">({section.list.length})</span>
              </h2>
              {section.list.length === 0 ? (
                <div className="oc-card rounded-[14px] p-6 text-sm text-dim">
                  None paired yet. Power on a device or spin the cranks and it will appear here automatically.
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">{section.list.map(deviceCard)}</div>
              )}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
