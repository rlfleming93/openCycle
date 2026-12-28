import { useCallback, useEffect, useState } from 'react';

import type { DeviceSample, RiderProfile } from '@opencycle/shared';

import GarminConnect from '../components/GarminConnect.js';
import ProfileForm from '../components/ProfileForm.js';
import { powerZonesForFtp } from '../lib/analytics.js';
import {
  deleteProfile,
  ftpFromHistory,
  listDevices,
  listProfiles,
  updateProfile,
  type ListedDevice,
} from '../lib/api.js';
import { identityColor } from '../lib/identity.js';
import { useAppStore } from '../store.js';

type EditingState = { mode: 'create' } | { mode: 'edit'; profile: RiderProfile } | null;

function DeviceAssignment({
  label,
  device,
  status,
  sample,
}: {
  label: string;
  device: ListedDevice;
  status: string | undefined;
  sample: DeviceSample | undefined;
}) {
  const displayName = device.name === '' ? 'Unnamed device' : device.name;
  const statusLabel = status ?? 'standby';
  const live = sample !== undefined && Date.now() - sample.ts < 8000;
  const dotClass =
    status === 'connected' || status === 'controlAcquired'
      ? 'bg-on shadow-[0_0_6px_rgb(94_230_168/0.7)]'
      : status === 'connecting'
        ? 'bg-under animate-pulse'
        : status === 'disconnected' || status === 'error' || status === 'controlLost'
          ? 'bg-danger'
          : 'bg-dim/60';
  const connected = status === 'connected' || status === 'controlAcquired';
  const connecting = status === 'connecting';
  const failed = status === 'disconnected' || status === 'error' || status === 'controlLost';
  const statusText = connected
    ? 'Connected'
    : connecting
      ? 'Connecting…'
      : failed
        ? 'Offline'
        : 'Standby';
  return (
    <div className="flex items-center justify-between gap-2 rounded-[8px] border border-line/70 bg-deep/70 px-3 py-2 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <span
          aria-label={`${displayName} status: ${statusLabel}`}
          className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`}
          role="img"
          title={statusLabel}
        />
        <span className="text-dim">{label}</span>
        <span className="truncate font-medium text-ink">{displayName}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {live && sample.powerW !== undefined && (
          <span className="font-mono text-xs text-on tabular-nums">{Math.round(sample.powerW)} W</span>
        )}
        {live && sample.hrBpm !== undefined && (
          <span className="font-mono text-xs text-danger tabular-nums">♥ {Math.round(sample.hrBpm)} bpm</span>
        )}
        <span
          className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
            connected
              ? 'border-on/40 bg-on/10 text-on'
              : connecting
                ? 'border-under/40 bg-under/10 text-under'
                : failed
                  ? 'border-danger/40 bg-danger/10 text-danger'
                  : 'border-line text-dim'
          }`}
        >
          {statusText}
        </span>
      </div>
    </div>
  );
}

export default function ProfilesPage() {
  const [profiles, setProfiles] = useState<RiderProfile[]>([]);
  const [devices, setDevices] = useState<ListedDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<EditingState>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [estimatingId, setEstimatingId] = useState<string | null>(null);
  const [togglingAutoId, setTogglingAutoId] = useState<string | null>(null);
  /** profileId -> last history FTP estimate; null = no qualifying power data. */
  const [estimates, setEstimates] = useState<Record<string, number | null>>({});
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const deviceStatus = useAppStore((state) => state.deviceStatus);
  const deviceSamples = useAppStore((state) => state.deviceSamples);

  const load = useCallback(async () => {
    try {
      setError(null);
      const [loadedProfiles, loadedDevices] = await Promise.all([listProfiles(), listDevices()]);
      setProfiles(loadedProfiles);
      setDevices(loadedDevices);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleDelete(profile: RiderProfile) {
    if (!window.confirm(`Delete profile "${profile.name}"? This cannot be undone.`)) return;
    setDeletingId(profile.id);
    setError(null);
    try {
      await deleteProfile(profile.id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingId(null);
    }
  }

  async function handleEstimate(profile: RiderProfile) {
    setError(null);
    setEstimatingId(profile.id);
    try {
      const { ftpW } = await ftpFromHistory(profile.id);
      setEstimates((prev) => ({ ...prev, [profile.id]: ftpW }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setEstimatingId(null);
    }
  }

  async function handleApplyFtp(profile: RiderProfile, ftpW: number) {
    setError(null);
    setApplyingId(profile.id);
    try {
      const fresh = (await listProfiles()).find((p) => p.id === profile.id);
      if (fresh === undefined) {
        setError('Profile no longer exists.');
        return;
      }
      const { id, ...rest } = fresh;
      await updateProfile(id, { ...rest, ftpW });
      setEstimates((prev) => {
        const next = { ...prev };
        delete next[profile.id];
        return next;
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplyingId(null);
    }
  }

  async function handleToggleAutoUpload(profile: RiderProfile) {
    if (profile.garmin === undefined) {
      setEditing({ mode: 'edit', profile });
      return;
    }
    setTogglingAutoId(profile.id);
    setError(null);
    try {
      const fresh = (await listProfiles()).find((p) => p.id === profile.id);
      if (fresh === undefined || fresh.garmin === undefined) return;
      const { id, ...rest } = fresh;
      await updateProfile(id, {
        ...rest,
        garmin: { ...fresh.garmin, autoUpload: fresh.garmin.autoUpload !== true },
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingAutoId(null);
    }
  }

  return (
    <div className="mx-auto max-w-6xl animate-page-in px-6 py-8">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-4xl font-bold uppercase tracking-[0.06em] text-ink">Rider Profiles</h1>
          <p className="mt-1 text-sm text-dim">
            FTP power zones, paired hardware, and independent Garmin Connect auto-upload per rider.
          </p>
        </div>
        {editing === null && (
          <button
            onClick={() => setEditing({ mode: 'create' })}
            className="shrink-0 rounded-[8px] bg-on px-4 py-2 font-display text-sm font-semibold uppercase tracking-[0.08em] text-void hover:bg-on/85"
          >
            + New profile
          </button>
        )}
      </div>

      {error !== null && (
        <p className="mb-4 rounded-[10px] border border-danger/40 bg-danger/10 px-4 py-2.5 text-sm text-danger">
          {error}
        </p>
      )}

      {editing !== null && (
        <div className="oc-card mb-8 rounded-[16px] p-6">
          <h2 className="mb-4 font-display text-xl font-semibold uppercase tracking-[0.06em] text-ink">
            {editing.mode === 'create' ? 'New rider profile' : `Edit ${editing.profile.name}`}
          </h2>
          <ProfileForm
            initial={editing.mode === 'edit' ? editing.profile : undefined}
            devices={devices}
            onSaved={() => {
              setEditing(null);
              void load();
            }}
            onCancel={() => setEditing(null)}
          />
        </div>
      )}

      {loading && editing === null && <p className="text-dim">Loading profiles…</p>}

      {!loading && editing === null && profiles.length === 0 && (
        <div className="oc-card rounded-[16px] p-8 text-center text-dim">
          No profiles yet. Create a rider profile to set FTP, assign a trainer, and enable Garmin auto-upload.
        </div>
      )}

      {profiles.length > 0 && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          {profiles.map((p, index) => {
            const trainer = devices.find((device) => device.kind === 'trainer' && device.riderId === p.id);
            const hrm = devices.find((device) => device.kind === 'hrm' && device.riderId === p.id);
            const accent = identityColor(index);
            const wkg = p.weightKg > 0 ? (p.ftpW / p.weightKg).toFixed(2) : '—';
            const zones = powerZonesForFtp(p.ftpW);
            const autoUploadOn = p.garmin?.autoUpload === true;

            return (
              <article key={p.id} className="oc-card overflow-hidden rounded-[16px]">
                <div className="h-[3px] w-full" style={{ backgroundColor: accent }} />
                <div className="p-6">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2.5">
                        <span
                          aria-hidden="true"
                          className="h-3 w-3 shrink-0 rounded-full"
                          style={{ backgroundColor: accent }}
                        />
                        <h3 className="truncate font-display text-2xl font-bold uppercase tracking-[0.06em] text-ink">
                          {p.name}
                        </h3>
                        <span className="shrink-0 rounded-full border border-line bg-deep px-2.5 py-0.5 font-mono text-xs text-on tabular-nums">
                          {wkg} W/kg
                        </span>
                      </div>
                      {p.garmin !== undefined && (
                        <p className="mt-1 truncate text-xs text-dim">{p.garmin.email}</p>
                      )}
                    </div>
                    <div className="flex shrink-0 gap-2">
                      <button
                        onClick={() => setEditing({ mode: 'edit', profile: p })}
                        className="rounded-[8px] border border-line bg-deep/70 px-2.5 py-1 text-xs font-medium text-ink/90 hover:bg-ink/10"
                      >
                        Edit
                      </button>
                      <button
                        onClick={() => void handleDelete(p)}
                        disabled={deletingId === p.id}
                        className="rounded-[8px] border border-danger/35 bg-danger/5 px-2.5 py-1 text-xs font-medium text-danger hover:bg-danger/15 disabled:opacity-50"
                      >
                        {deletingId === p.id ? 'Deleting…' : 'Delete'}
                      </button>
                    </div>
                  </div>

                  {/* Key physiology metrics */}
                  <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    <div className="rounded-[10px] border border-line/70 bg-deep/70 px-3 py-2">
                      <p className="text-[11px] uppercase tracking-wider text-dim">FTP</p>
                      <p className="mt-0.5 font-display text-xl font-bold text-ink tabular-nums">{p.ftpW} W</p>
                    </div>
                    <div className="rounded-[10px] border border-line/70 bg-deep/70 px-3 py-2">
                      <p className="text-[11px] uppercase tracking-wider text-dim">Weight</p>
                      <p className="mt-0.5 font-display text-xl font-bold text-ink tabular-nums">{p.weightKg} kg</p>
                    </div>
                    <div className="rounded-[10px] border border-line/70 bg-deep/70 px-3 py-2">
                      <p className="text-[11px] uppercase tracking-wider text-dim">Rest HR</p>
                      <p className="mt-0.5 font-display text-xl font-bold text-ink tabular-nums">
                        {p.restingHr !== undefined ? `${p.restingHr}` : '—'}
                        {p.restingHr !== undefined && <span className="ml-0.5 text-xs font-normal text-dim">bpm</span>}
                      </p>
                    </div>
                    <div className="rounded-[10px] border border-line/70 bg-deep/70 px-3 py-2">
                      <p className="text-[11px] uppercase tracking-wider text-dim">Max HR</p>
                      <p className="mt-0.5 font-display text-xl font-bold text-ink tabular-nums">
                        {p.maxHr !== undefined ? `${p.maxHr}` : '—'}
                        {p.maxHr !== undefined && <span className="ml-0.5 text-xs font-normal text-dim">bpm</span>}
                      </p>
                    </div>
                  </div>

                  {/* Coggan 6-zone power bands */}
                  <div className="mt-4">
                    <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wider text-dim">Power Zones</p>
                    <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
                      {zones.map((z) => (
                        <div
                          key={z.zone}
                          className="rounded-[8px] border border-line/60 bg-deep/60 px-2 py-1.5 text-center"
                          title={`${z.zone} ${z.name} (${z.minPct}–${z.maxPct ?? '∞'}% FTP)`}
                        >
                          <div className="flex items-center justify-center gap-1">
                            <span
                              aria-hidden="true"
                              className="h-1.5 w-1.5 rounded-full"
                              style={{ backgroundColor: z.color }}
                            />
                            <span className="font-display text-xs font-semibold text-ink">{z.zone}</span>
                          </div>
                          <p className="mt-0.5 font-mono text-[11px] text-dim tabular-nums">
                            {z.maxW === null ? `>${z.minW - 1}` : z.minW === 0 ? `<${z.maxW}` : `${z.minW}–${z.maxW}`}
                          </p>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Assigned Hardware */}
                  {(trainer !== undefined || hrm !== undefined) && (
                    <div className="mt-4 space-y-1.5">
                      {trainer !== undefined && (
                        <DeviceAssignment
                          label="Trainer"
                          device={trainer}
                          status={deviceStatus[trainer.id]}
                          sample={deviceSamples[trainer.id]}
                        />
                      )}
                      {hrm !== undefined && (
                        <DeviceAssignment
                          label="HRM"
                          device={hrm}
                          status={deviceStatus[hrm.id]}
                          sample={deviceSamples[hrm.id]}
                        />
                      )}
                    </div>
                  )}

                  {/* Garmin Connect + Auto-Upload section */}
                  <div className="mt-4 space-y-3 border-t border-line pt-4">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-display text-xs font-semibold uppercase tracking-[0.08em] text-dim">
                        Garmin Connect
                      </span>
                      <button
                        type="button"
                        disabled={togglingAutoId === p.id}
                        onClick={() => void handleToggleAutoUpload(p)}
                        className={`flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                          autoUploadOn
                            ? 'border-on/40 bg-on/12 text-on hover:bg-on/20'
                            : 'border-line bg-deep text-dim hover:text-ink'
                        }`}
                        title={
                          p.garmin === undefined
                            ? 'Add a Garmin email in Edit to enable auto-upload'
                            : 'Toggle automatic Garmin Connect upload when rides finish'
                        }
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${autoUploadOn ? 'bg-on' : 'bg-dim/60'}`}
                        />
                        Auto-upload {autoUploadOn ? 'ON' : 'OFF'}
                      </button>
                    </div>
                    <GarminConnect riderId={p.id} />
                  </div>

                  {/* FTP history estimator */}
                  <div className="mt-4 border-t border-line/70 pt-3">
                    {estimates[p.id] === undefined ? (
                      <button
                        onClick={() => void handleEstimate(p)}
                        disabled={estimatingId === p.id}
                        className="rounded-[8px] border border-line bg-deep/60 px-2.5 py-1 text-xs text-dim hover:bg-ink/10 hover:text-ink disabled:opacity-50"
                      >
                        {estimatingId === p.id ? 'Estimating…' : 'Estimate FTP from 6-month history'}
                      </button>
                    ) : estimates[p.id] === null ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-xs text-dim">No qualifying power data in the last 6 months</p>
                        <button
                          onClick={() => void handleEstimate(p)}
                          disabled={estimatingId === p.id}
                          className="rounded-[8px] border border-line px-2 py-0.5 text-xs text-ink/90 hover:bg-ink/10 disabled:opacity-50"
                        >
                          Retry
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-xs text-ink/90">
                          History suggests <strong className="font-mono text-on">{estimates[p.id]} W</strong> FTP
                        </p>
                        <button
                          onClick={() => void handleApplyFtp(p, estimates[p.id]!)}
                          disabled={applyingId === p.id}
                          className="rounded-[8px] border border-on/40 bg-on/10 px-2.5 py-0.5 text-xs font-medium text-on hover:bg-on/20 disabled:opacity-50"
                        >
                          {applyingId === p.id ? 'Applying…' : 'Apply FTP'}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
