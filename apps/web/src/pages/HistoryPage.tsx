import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { RiderProfile } from '@opencycle/shared';
import {
  deleteRide,
  fitUrl,
  listProfiles,
  listRides,
  uploadPendingGarmin,
  uploadRide,
  type RideListItem,
  type RideUploadStatus,
} from '../lib/api.js';

interface RideSummary {
  durationS: number;
  distanceM: number;
  avgPowerW: number;
  weightedPowerW: number;
  avgHrBpm: number | null;
  trainingLoad: number | null;
}

function parseSummary(value: unknown): RideSummary | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.durationS !== 'number' ||
    typeof raw.distanceM !== 'number' ||
    typeof raw.avgPowerW !== 'number' ||
    typeof raw.weightedPowerW !== 'number'
  ) {
    return null;
  }
  return {
    durationS: raw.durationS,
    distanceM: raw.distanceM,
    avgPowerW: raw.avgPowerW,
    weightedPowerW: raw.weightedPowerW,
    avgHrBpm: typeof raw.avgHrBpm === 'number' ? raw.avgHrBpm : null,
    trainingLoad: typeof raw.trainingLoad === 'number' ? raw.trainingLoad : null,
  };
}

function formatDuration(totalSeconds: number): string {
  const total = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatTotalHours(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function formatDate(ts: number): string {
  return new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function tabClass(active: boolean): string {
  return active
    ? 'rounded-full bg-on/15 px-4 py-1.5 text-sm font-medium text-on shadow-[inset_0_0_0_1px_rgb(94_230_168/0.35)]'
    : 'rounded-full px-4 py-1.5 text-sm text-dim hover:bg-ink/5 hover:text-ink';
}

function GarminCell({
  ride,
  busy,
  onUpload,
}: {
  ride: RideListItem;
  busy: boolean;
  onUpload: (rideId: string) => void;
}) {
  if (ride.endedAt === null) {
    return <span className="text-xs text-dim/70">Active</span>;
  }
  const st: RideUploadStatus | null = ride.uploadStatus;
  if (st === 'uploaded') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-on/35 bg-on/10 px-2.5 py-0.5 text-xs font-medium text-on">
        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-on" />
        Uploaded
      </span>
    );
  }
  if (st === 'pending' || st === 'uploading') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-over/35 bg-over/10 px-2.5 py-0.5 text-xs font-medium text-over">
        <span aria-hidden="true" className="h-1.5 w-1.5 animate-pulse rounded-full bg-over" />
        {st === 'uploading' ? 'Uploading…' : 'Queued'}
      </span>
    );
  }
  if (st === 'failed') {
    return (
      <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
        <span
          className="inline-flex items-center gap-1 rounded-full border border-danger/40 bg-danger/10 px-2 py-0.5 text-xs font-medium text-danger"
          title={ride.uploadError ?? 'Upload failed'}
        >
          Failed
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={() => onUpload(ride.id)}
          className="rounded-[6px] border border-line bg-deep px-2 py-0.5 text-xs text-ink hover:border-on/50 hover:text-on disabled:opacity-40"
        >
          {busy ? '…' : 'Retry'}
        </button>
      </div>
    );
  }
  return (
    <div onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        disabled={busy}
        onClick={() => onUpload(ride.id)}
        className="rounded-[6px] border border-line bg-deep px-2.5 py-0.5 text-xs text-dim hover:border-on/50 hover:text-on disabled:opacity-40"
      >
        {busy ? 'Queuing…' : 'Upload'}
      </button>
    </div>
  );
}

export function HistoryPage() {
  const navigate = useNavigate();
  const [rides, setRides] = useState<RideListItem[]>([]);
  const [profiles, setProfiles] = useState<RiderProfile[]>([]);
  const [filter, setFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [uploadingId, setUploadingId] = useState<string | null>(null);
  const [batchUploading, setBatchUploading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const [rideList, profileList] = await Promise.all([listRides(), listProfiles()]);
      setRides(rideList);
      setProfiles(profileList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load ride history.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Poll quietly while any ride is actively queued or uploading to Garmin.
  const anyInFlight = rides.some((r) => r.uploadStatus === 'pending' || r.uploadStatus === 'uploading');
  useEffect(() => {
    if (!anyInFlight) return;
    const id = window.setInterval(() => void load(true), 3000);
    return () => window.clearInterval(id);
  }, [anyInFlight, load]);

  const nameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const profile of profiles) map.set(profile.id, profile.name);
    return map;
  }, [profiles]);

  const filtered = useMemo(
    () => (filter === 'all' ? rides : rides.filter((ride) => ride.riderId === filter)),
    [rides, filter],
  );

  const stats = useMemo(() => {
    let totalDurationS = 0;
    let totalDistanceM = 0;
    let totalWorkKj = 0;
    let pendingCount = 0;
    for (const r of filtered) {
      const s = parseSummary(r.summary);
      if (s !== null) {
        totalDurationS += s.durationS;
        totalDistanceM += s.distanceM;
        totalWorkKj += (s.avgPowerW * s.durationS) / 1000;
      }
      if (r.endedAt !== null && (r.uploadStatus === null || r.uploadStatus === 'failed')) {
        if (s === null || (s.durationS >= 30 && (s.avgPowerW > 0 || s.distanceM > 0))) {
          pendingCount++;
        }
      }
    }
    return { totalDurationS, totalDistanceM, totalWorkKj, pendingCount };
  }, [filtered]);

  async function handleUploadOne(rideId: string) {
    setUploadingId(rideId);
    setError(null);
    setNotice(null);
    try {
      await uploadRide(rideId);
      setRides((prev) =>
        prev.map((r) => (r.id === rideId ? { ...r, uploadStatus: 'pending', uploadError: null } : r)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to queue Garmin upload.');
    } finally {
      setUploadingId(null);
    }
  }

  async function handleUploadPendingForFilter() {
    setBatchUploading(true);
    setError(null);
    setNotice(null);
    try {
      const targetRiderIds = filter === 'all' ? profiles.map((p) => p.id) : [filter];
      let totalQueued = 0;
      for (const rid of targetRiderIds) {
        try {
          const { queued } = await uploadPendingGarmin(rid);
          totalQueued += queued;
        } catch {
          // Rider may not have an active Garmin login; continue others.
        }
      }
      setNotice(
        totalQueued > 0
          ? `Queued ${totalQueued} pending ${totalQueued === 1 ? 'ride' : 'rides'} for Garmin Connect.`
          : 'No eligible pending rides (check Garmin login in Profiles if rides failed).',
      );
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to queue pending uploads.');
    } finally {
      setBatchUploading(false);
    }
  }

  async function handleDelete(ride: RideListItem) {
    const riderName = nameById.get(ride.riderId) ?? 'rider';
    if (!window.confirm(`Delete ${riderName}'s ride from ${formatDate(ride.startedAt)}? This removes the FIT file.`)) {
      return;
    }
    setDeletingId(ride.id);
    setError(null);
    try {
      await deleteRide(ride.id);
      setRides((prev) => prev.filter((r) => r.id !== ride.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete ride.');
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="mx-auto max-w-6xl animate-page-in px-6 py-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-4xl font-bold uppercase tracking-[0.06em] text-ink">Ride History</h1>
          <p className="mt-1 text-sm text-dim">Recorded sessions, FIT exports, and Garmin Connect upload status.</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={tabClass(filter === 'all')} onClick={() => setFilter('all')}>
            All
          </button>
          {profiles.map((profile) => (
            <button
              key={profile.id}
              type="button"
              className={tabClass(filter === profile.id)}
              onClick={() => setFilter(profile.id)}
            >
              {profile.name}
            </button>
          ))}
          {stats.pendingCount > 0 && (
            <button
              type="button"
              disabled={batchUploading}
              onClick={() => void handleUploadPendingForFilter()}
              className="ml-2 rounded-full border border-over/45 bg-over/12 px-3.5 py-1.5 text-xs font-semibold text-over hover:bg-over/20 disabled:opacity-40"
            >
              {batchUploading ? 'Queuing…' : `Upload ${stats.pendingCount} pending`}
            </button>
          )}
        </div>
      </div>

      {/* Summary KPI strip */}
      {!loading && filtered.length > 0 && (
        <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="oc-card rounded-[14px] px-4 py-3.5">
            <p className="text-xs uppercase tracking-wider text-dim">Rides</p>
            <p className="mt-0.5 font-display text-2xl font-bold text-ink tabular-nums">{filtered.length}</p>
          </div>
          <div className="oc-card rounded-[14px] px-4 py-3.5">
            <p className="text-xs uppercase tracking-wider text-dim">Ride Time</p>
            <p className="mt-0.5 font-display text-2xl font-bold text-ink tabular-nums">
              {formatTotalHours(stats.totalDurationS)}
            </p>
          </div>
          <div className="oc-card rounded-[14px] px-4 py-3.5">
            <p className="text-xs uppercase tracking-wider text-dim">Distance</p>
            <p className="mt-0.5 font-display text-2xl font-bold text-ink tabular-nums">
              {(stats.totalDistanceM / 1000).toFixed(1)} <span className="text-sm font-normal text-dim">km</span>
            </p>
          </div>
          <div className="oc-card rounded-[14px] px-4 py-3.5">
            <p className="text-xs uppercase tracking-wider text-dim">Total Work</p>
            <p className="mt-0.5 font-display text-2xl font-bold text-ink tabular-nums">
              {Math.round(stats.totalWorkKj).toLocaleString()}{' '}
              <span className="text-sm font-normal text-dim">kJ</span>
            </p>
          </div>
        </div>
      )}

      {notice !== null && (
        <p className="mt-4 rounded-[10px] border border-on/35 bg-on/10 px-4 py-2 text-sm text-on">{notice}</p>
      )}

      {loading ? (
        <p className="mt-8 text-dim">Loading rides…</p>
      ) : error !== null ? (
        <div className="mt-8 rounded-[14px] border border-danger/40 bg-danger/10 p-4 text-sm text-danger">
          <p>{error}</p>
          <button type="button" onClick={() => void load()} className="mt-3 text-danger underline hover:text-danger/80">
            Retry
          </button>
        </div>
      ) : rides.length === 0 ? (
        <p className="oc-card mt-8 rounded-[14px] p-8 text-center text-dim">No rides recorded yet.</p>
      ) : filtered.length === 0 ? (
        <p className="oc-card mt-8 rounded-[14px] p-8 text-center text-dim">No rides for this rider yet.</p>
      ) : (
        <div className="oc-card mt-6 overflow-x-auto rounded-[16px]">
          <table className="w-full text-left">
            <thead>
              <tr className="border-b border-line text-xs uppercase tracking-wider text-dim">
                <th className="px-4 py-3.5">Date</th>
                <th className="py-3.5 pr-4">Rider</th>
                <th className="py-3.5 pr-4">Workout</th>
                <th className="py-3.5 pr-4">Duration</th>
                <th className="py-3.5 pr-4">Distance</th>
                <th className="py-3.5 pr-4">Weighted Power</th>
                <th className="py-3.5 pr-4">Load</th>
                <th className="py-3.5 pr-4">Garmin</th>
                <th className="px-4 py-3.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((ride) => {
                const summary = parseSummary(ride.summary);
                const riderName = nameById.get(ride.riderId) ?? 'Unknown rider';
                const fitName = `${riderName}-${new Date(ride.startedAt).toISOString().slice(0, 10)}.fit`;
                return (
                  <tr
                    key={ride.id}
                    onClick={() => navigate(`/history/${ride.id}`)}
                    className="cursor-pointer border-t border-line/70 text-sm transition-colors hover:bg-ink/[0.04]"
                  >
                    <td className="px-4 py-3 text-ink/90">{formatDate(ride.startedAt)}</td>
                    <td className="py-3 pr-4 font-medium text-ink">{riderName}</td>
                    <td className="py-3 pr-4 text-dim">{ride.workoutName ?? 'Free ride'}</td>
                    <td className="py-3 pr-4 tabular-nums text-ink/90">
                      {summary === null ? '—' : formatDuration(summary.durationS)}
                    </td>
                    <td className="py-3 pr-4 tabular-nums text-ink/90">
                      {summary === null ? '—' : `${(summary.distanceM / 1000).toFixed(1)} km`}
                    </td>
                    <td className="py-3 pr-4 tabular-nums text-ink/90">
                      {summary === null ? '—' : `${Math.round(summary.weightedPowerW)} W`}
                    </td>
                    <td className="py-3 pr-4 tabular-nums text-ink/90">
                      {summary === null || summary.trainingLoad === null ? '—' : summary.trainingLoad.toFixed(1)}
                    </td>
                    <td className="py-3 pr-4">
                      <GarminCell
                        ride={ride}
                        busy={uploadingId === ride.id}
                        onUpload={(id) => void handleUploadOne(id)}
                      />
                    </td>
                    <td className="px-4 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                      {ride.endedAt === null ? (
                        <span className="text-dim/70">—</span>
                      ) : (
                        <div className="inline-flex items-center gap-1">
                          <a
                            href={fitUrl(ride.id)}
                            download={fitName}
                            title="Download FIT"
                            aria-label={`Download FIT for ${riderName}`}
                            className="inline-flex rounded-[8px] p-1.5 text-dim hover:bg-ink/10 hover:text-on"
                          >
                            <svg
                              xmlns="http://www.w3.org/2000/svg"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              className="h-4 w-4"
                            >
                              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                              <polyline points="7 10 12 15 17 10" />
                              <line x1="12" y1="15" x2="12" y2="3" />
                            </svg>
                          </a>
                          <button
                            type="button"
                            disabled={deletingId === ride.id}
                            onClick={() => void handleDelete(ride)}
                            title="Delete ride"
                            aria-label={`Delete ride for ${riderName}`}
                            className="inline-flex rounded-[8px] p-1.5 text-dim hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                          >
                            <svg
                              xmlns="http://www.w3.org/2000/svg"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              className="h-4 w-4"
                            >
                              <polyline points="3 6 5 6 21 6" />
                              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                              <path d="M10 11v6" />
                              <path d="M14 11v6" />
                            </svg>
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
