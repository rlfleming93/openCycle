import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type { RiderProfile } from '@opencycle/shared';
import { computePeakPowers, computeZoneDistribution } from '../lib/analytics.js';
import {
  deleteRide,
  fitUrl,
  ftpEstimates,
  listProfiles,
  listRideSamples,
  listRides,
  rideUploadStatus,
  updateProfile,
  uploadRide,
  type FtpEstimates,
  type RideListItem,
  type RideUploadStatus,
} from '../lib/api.js';
import { RideChart, type RideChartSample } from '../components/RideChart.js';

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

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="oc-card rounded-[14px] p-4">
      <p className="text-[11px] uppercase tracking-wider text-dim">{label}</p>
      <p className="mt-1 font-display text-2xl font-bold tabular-nums text-ink">{value}</p>
      {sub !== undefined && <p className="mt-0.5 text-xs text-dim tabular-nums">{sub}</p>}
    </div>
  );
}

const UPLOAD_PILL_CLASS: Record<RideUploadStatus, string> = {
  pending: 'border-over/40 bg-over/10 text-over',
  uploading: 'border-over/40 bg-over/10 text-over',
  uploaded: 'border-on/40 bg-on/10 text-on',
  failed: 'border-danger/40 bg-danger/10 text-danger',
};

const UPLOAD_PILL_LABEL: Record<RideUploadStatus, string> = {
  pending: 'Queued',
  uploading: 'Uploading…',
  uploaded: 'Uploaded',
  failed: 'Upload failed',
};

function UploadPill({ status, error }: { status: RideUploadStatus | null; error: string | null }) {
  if (status === null) return null;
  return (
    <span
      className={`rounded-full border px-3 py-1 text-sm font-medium ${UPLOAD_PILL_CLASS[status]}`}
      title={status === 'failed' && error !== null ? error : undefined}
    >
      {UPLOAD_PILL_LABEL[status]}
    </span>
  );
}

export function RideDetailPage() {
  const { rideId } = useParams();
  const navigate = useNavigate();
  const [rides, setRides] = useState<RideListItem[]>([]);
  const [profiles, setProfiles] = useState<RiderProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [samples, setSamples] = useState<RideChartSample[] | null>(null);
  const [samplesLoading, setSamplesLoading] = useState(false);
  const [samplesError, setSamplesError] = useState<string | null>(null);
  const [samplesAttempt, setSamplesAttempt] = useState(0);

  const [ftpEstimate, setFtpEstimate] = useState<FtpEstimates | null>(null);
  const [ftpError, setFtpError] = useState<string | null>(null);
  const [ftpAttempt, setFtpAttempt] = useState(0);
  const [applyingFtp, setApplyingFtp] = useState<'ramp' | 'twentyMin' | null>(null);
  const [appliedFtp, setAppliedFtp] = useState<number | null>(null);

  const [uploadStatus, setUploadStatus] = useState<RideUploadStatus | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadActionError, setUploadActionError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [rideList, profileList] = await Promise.all([listRides(), listProfiles()]);
      setRides(rideList);
      setProfiles(profileList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load ride details.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const ride = useMemo(() => rides.find((r) => r.id === rideId) ?? null, [rides, rideId]);
  const profile = useMemo(() => profiles.find((p) => p.id === ride?.riderId), [profiles, ride]);
  const summary = useMemo(() => (ride === null ? null : parseSummary(ride.summary)), [ride]);

  const zoneDistribution = useMemo(
    () => (samples !== null && samples.length > 0 && profile !== undefined ? computeZoneDistribution(samples, profile.ftpW) : []),
    [samples, profile],
  );
  const peakEfforts = useMemo(
    () => (samples !== null && samples.length > 0 ? computePeakPowers(samples) : []),
    [samples],
  );

  useEffect(() => {
    if (ride === null) {
      setSamples(null);
      setSamplesError(null);
      return;
    }
    let cancelled = false;
    setSamples(null);
    setSamplesLoading(true);
    setSamplesError(null);
    listRideSamples(ride.id)
      .then((rows) => {
        if (!cancelled) setSamples(rows);
      })
      .catch((err) => {
        if (!cancelled) setSamplesError(err instanceof Error ? err.message : 'Failed to load ride samples.');
      })
      .finally(() => {
        if (!cancelled) setSamplesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [ride, samplesAttempt]);

  useEffect(() => {
    if (ride === null) return;
    setUploadStatus(ride.uploadStatus);
    setUploadError(ride.uploadError);
    setUploadActionError(null);
  }, [ride]);

  useEffect(() => {
    if (ride === null || (uploadStatus !== 'pending' && uploadStatus !== 'uploading')) return;
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const poll = async () => {
      try {
        const row = await rideUploadStatus(ride.id);
        if (cancelled) return;
        setUploadStatus(row.uploadStatus);
        setUploadError(row.uploadError);
        if (row.uploadStatus !== 'pending' && row.uploadStatus !== 'uploading' && timer !== undefined) {
          clearInterval(timer);
          timer = undefined;
        }
      } catch {
        // retry next tick
      }
    };
    void poll();
    timer = setInterval(() => void poll(), 3000);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearInterval(timer);
    };
  }, [ride, uploadStatus]);

  useEffect(() => {
    if (ride === null || ride.endedAt === null) {
      setFtpEstimate(null);
      setFtpError(null);
      setAppliedFtp(null);
      return;
    }
    let cancelled = false;
    setFtpEstimate(null);
    setFtpError(null);
    setAppliedFtp(null);
    ftpEstimates(ride.id)
      .then((estimate) => {
        if (!cancelled) setFtpEstimate(estimate);
      })
      .catch((err) => {
        if (!cancelled) setFtpError(err instanceof Error ? err.message : 'Failed to load FTP estimates.');
      });
    return () => {
      cancelled = true;
    };
  }, [ride, ftpAttempt]);

  async function handleUpload() {
    if (ride === null) return;
    setUploadActionError(null);
    setUploading(true);
    try {
      await uploadRide(ride.id);
      setUploadStatus('pending');
      setUploadError(null);
    } catch (err) {
      setUploadActionError(err instanceof Error ? err.message : 'Failed to queue the upload.');
    } finally {
      setUploading(false);
    }
  }

  async function handleDelete() {
    if (ride === null) return;
    if (!window.confirm('Delete this ride and its FIT file permanently?')) return;
    setDeleting(true);
    try {
      await deleteRide(ride.id);
      navigate('/history');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete ride.');
      setDeleting(false);
    }
  }

  async function handleApplyFtp(kind: 'ramp' | 'twentyMin') {
    if (profile === undefined || ftpEstimate === null) return;
    const estimate = kind === 'ramp' ? ftpEstimate.ramp : ftpEstimate.twentyMin;
    if (estimate === null || estimate <= 0) return;
    const ftpW = Math.round(estimate);
    setFtpError(null);
    setApplyingFtp(kind);
    try {
      const fresh = (await listProfiles()).find((p) => p.id === profile.id);
      if (fresh === undefined) {
        setFtpError('Profile no longer exists.');
        return;
      }
      const { id, ...rest } = fresh;
      await updateProfile(id, { ...rest, ftpW });
      setAppliedFtp(ftpW);
      setProfiles(await listProfiles());
    } catch (err) {
      setFtpError(err instanceof Error ? err.message : 'Failed to update FTP.');
    } finally {
      setApplyingFtp(null);
    }
  }

  if (loading) {
    return <p className="p-8 text-dim">Loading ride…</p>;
  }

  if (error !== null) {
    return (
      <div className="mx-auto max-w-5xl px-6 py-8">
        <div className="rounded-[14px] border border-danger/40 bg-danger/10 p-4 text-sm text-danger">
          <p>{error}</p>
          <button type="button" onClick={() => void load()} className="mt-3 text-danger underline hover:text-danger/80">
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (ride === null) {
    return (
      <div className="mx-auto max-w-5xl px-6 py-8">
        <p className="text-dim">Ride not found.</p>
        <Link to="/history" className="mt-3 inline-block text-sm text-on hover:text-on">
          Back to history
        </Link>
      </div>
    );
  }

  const riderName = profile?.name ?? 'Unknown rider';
  const fitName = `${riderName}-${new Date(ride.startedAt).toISOString().slice(0, 10)}.fit`;
  const workKj = summary !== null ? Math.round((summary.avgPowerW * summary.durationS) / 1000) : null;
  const intensityFactor =
    summary !== null && profile !== undefined && profile.ftpW > 0 ? summary.weightedPowerW / profile.ftpW : null;
  const needsLoginHint =
    uploadError !== null &&
    (uploadError.toLowerCase().includes('profile') ||
      uploadError.toLowerCase().includes('sign in') ||
      uploadError.toLowerCase().includes('expired'));

  return (
    <div className="mx-auto max-w-6xl animate-page-in px-6 py-8">
      <Link to="/history" className="text-sm text-dim hover:text-ink">
        ← Ride History
      </Link>

      <div className="mt-4 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-4xl font-bold uppercase tracking-[0.06em] text-ink">
            {riderName}
            {ride.workoutName !== null && <span className="text-dim"> · {ride.workoutName}</span>}
          </h1>
          <p className="mt-1 text-sm text-dim">
            {new Date(ride.startedAt).toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' })}
          </p>
        </div>
        {ride.endedAt !== null && (
          <div className="flex items-center gap-2.5">
            <a
              href={fitUrl(ride.id)}
              download={fitName}
              className="inline-flex items-center gap-2 rounded-[8px] bg-on px-4 py-2 text-sm font-semibold text-void hover:bg-on/85"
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
              Download FIT
            </a>
            <button
              type="button"
              disabled={deleting}
              onClick={() => void handleDelete()}
              className="rounded-[8px] border border-danger/35 bg-danger/10 px-3 py-2 text-sm text-danger hover:bg-danger/20 disabled:opacity-40"
            >
              {deleting ? 'Deleting…' : 'Delete'}
            </button>
          </div>
        )}
      </div>

      {/* Primary KPI Grid */}
      <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Duration" value={summary === null ? '—' : formatDuration(summary.durationS)} />
        <Stat label="Distance" value={summary === null ? '—' : `${(summary.distanceM / 1000).toFixed(1)} km`} />
        <Stat
          label="Avg Power"
          value={summary === null ? '—' : `${Math.round(summary.avgPowerW)} W`}
          sub={workKj !== null ? `${workKj} kJ work` : undefined}
        />
        <Stat
          label="Weighted Power"
          value={summary === null ? '—' : `${Math.round(summary.weightedPowerW)} W`}
          sub={intensityFactor !== null ? `IF ${intensityFactor.toFixed(2)}` : undefined}
        />
        <Stat label="Avg HR" value={summary === null || summary.avgHrBpm === null ? '—' : `${summary.avgHrBpm} bpm`} />
        <Stat
          label="Training Load"
          value={summary === null || summary.trainingLoad === null ? '—' : summary.trainingLoad.toFixed(1)}
        />
      </div>

      {/* Garmin Connect Upload Card */}
      {ride.endedAt !== null && (
        <section className="oc-card mt-6 rounded-[14px] p-4">
          <div className="flex flex-wrap items-center gap-4">
            <div className="min-w-44">
              <h2 className="font-display text-sm font-semibold uppercase tracking-[0.08em] text-ink">
                Garmin Connect
              </h2>
              <p className="mt-0.5 text-xs text-dim">FIT upload syncs to Garmin Connect (and Strava downstream).</p>
            </div>
            <button
              type="button"
              onClick={() => void handleUpload()}
              disabled={
                uploading ||
                uploadStatus === 'uploaded' ||
                uploadStatus === 'pending' ||
                uploadStatus === 'uploading'
              }
              className="rounded-[8px] bg-on px-4 py-2 text-sm font-semibold text-void hover:bg-on/85 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {uploading ? 'Queuing…' : uploadStatus === 'failed' ? 'Retry upload' : 'Upload to Garmin'}
            </button>
            <UploadPill status={uploadStatus} error={uploadError} />
          </div>
          {uploadActionError !== null && <p className="mt-2 text-xs text-danger">{uploadActionError}</p>}
          {uploadStatus === 'failed' && uploadError !== null && (
            <p className="mt-2 text-xs text-danger">
              {uploadError}{' '}
              {needsLoginHint && (
                <Link to="/profiles" className="font-medium underline hover:text-ink">
                  Reconnect Garmin in Profiles →
                </Link>
              )}
            </p>
          )}
        </section>
      )}

      {/* Power · ERG Target · HR · Cadence Chart */}
      <section className="mt-8">
        <h2 className="mb-3 font-display text-lg font-semibold uppercase tracking-[0.06em] text-ink">
          Power · ERG Target · HR · Cadence
        </h2>
        {samplesLoading ? (
          <div className="oc-card rounded-[14px] p-8 text-center text-sm text-dim">Loading telemetry…</div>
        ) : samplesError !== null ? (
          <div className="rounded-[14px] border border-danger/40 bg-danger/10 p-4 text-sm text-danger">
            <p>{samplesError}</p>
            <button
              type="button"
              onClick={() => setSamplesAttempt((n) => n + 1)}
              className="mt-3 text-danger underline hover:text-danger/80"
            >
              Retry
            </button>
          </div>
        ) : samples !== null && samples.length > 0 ? (
          <RideChart samples={samples} />
        ) : (
          <div className="oc-card rounded-[14px] p-8 text-center text-sm text-dim">
            No per-second samples were recorded for this ride.
          </div>
        )}
      </section>

      {/* Peak Power Best Efforts + Power Zone Distribution */}
      {samples !== null && samples.length > 0 && (
        <div className="mt-6 grid grid-cols-1 gap-5 lg:grid-cols-2">
          {/* Peak Best Efforts */}
          <section className="oc-card rounded-[16px] p-5">
            <h2 className="font-display text-base font-semibold uppercase tracking-[0.08em] text-ink">
              Peak Power Efforts
            </h2>
            <p className="mt-0.5 text-xs text-dim">Highest sustained rolling averages from this session.</p>
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
              {peakEfforts.map((effort) => (
                <div key={effort.label} className="rounded-[10px] border border-line/70 bg-deep/75 px-3 py-3 text-center">
                  <p className="font-display text-xs uppercase tracking-wider text-dim">{effort.label}</p>
                  <p className="mt-1 font-display text-2xl font-bold text-ink tabular-nums">
                    {effort.watts !== null ? `${effort.watts}` : '—'}
                    {effort.watts !== null && <span className="ml-0.5 text-xs font-normal text-dim">W</span>}
                  </p>
                  {effort.watts !== null && profile !== undefined && profile.weightKg > 0 && (
                    <p className="mt-0.5 font-mono text-[11px] text-on tabular-nums">
                      {(effort.watts / profile.weightKg).toFixed(2)} W/kg
                    </p>
                  )}
                </div>
              ))}
            </div>
          </section>

          {/* Time in Power Zones */}
          {zoneDistribution.length > 0 && (
            <section className="oc-card rounded-[16px] p-5">
              <div className="flex items-baseline justify-between">
                <h2 className="font-display text-base font-semibold uppercase tracking-[0.08em] text-ink">
                  Time in Power Zones
                </h2>
                {profile !== undefined && (
                  <span className="font-mono text-xs text-dim tabular-nums">FTP {profile.ftpW} W</span>
                )}
              </div>
              {/* Stacked spectrum bar */}
              <div className="mt-3 flex h-3.5 w-full overflow-hidden rounded-full bg-void">
                {zoneDistribution.map((z) =>
                  z.pct > 0 ? (
                    <div
                      key={z.zone}
                      style={{ width: `${z.pct}%`, backgroundColor: z.color }}
                      title={`${z.zone} ${z.name}: ${formatDuration(z.seconds)} (${Math.round(z.pct)}%)`}
                    />
                  ) : null,
                )}
              </div>
              <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-3">
                {zoneDistribution.map((z) => (
                  <div key={z.zone} className="flex items-center justify-between gap-2 text-xs">
                    <span className="flex items-center gap-1.5 text-dim">
                      <span
                        aria-hidden="true"
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: z.color }}
                      />
                      <span className="font-medium text-ink">{z.zone}</span>
                      <span className="truncate">{z.shortName}</span>
                    </span>
                    <span className="shrink-0 font-mono text-ink/90 tabular-nums">{formatDuration(z.seconds)}</span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      {/* FTP Estimate */}
      {ride.endedAt !== null && (
        <section className="oc-card mt-6 rounded-[14px] p-4">
          <h2 className="font-display text-sm font-semibold uppercase tracking-[0.08em] text-ink">FTP Estimate</h2>
          {ftpError !== null ? (
            <div className="mt-2 flex items-center gap-3 text-sm text-danger">
              <p>{ftpError}</p>
              <button
                type="button"
                onClick={() => setFtpAttempt((n) => n + 1)}
                className="text-danger underline hover:text-danger/80"
              >
                Retry
              </button>
            </div>
          ) : ftpEstimate === null ? (
            <p className="mt-2 text-sm text-dim">Estimating…</p>
          ) : ftpEstimate.ramp === null && ftpEstimate.twentyMin === null ? (
            <p className="mt-2 text-sm text-dim">No FTP estimate from this ride (requires a ramp test or 20 min effort).</p>
          ) : (
            <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink/90">
              {ftpEstimate.ramp !== null && (
                <span>
                  This ride suggests FTP ≈ {Math.round(ftpEstimate.ramp)} W (ramp)
                  <button
                    type="button"
                    onClick={() => void handleApplyFtp('ramp')}
                    disabled={applyingFtp !== null}
                    className="ml-2 rounded-[8px] border border-on/40 px-2 py-0.5 text-xs text-on hover:bg-on/10 disabled:opacity-50"
                  >
                    {applyingFtp === 'ramp'
                      ? 'Applying…'
                      : appliedFtp === Math.round(ftpEstimate.ramp)
                        ? 'Applied'
                        : 'Apply'}
                  </button>
                </span>
              )}
              {ftpEstimate.ramp !== null && ftpEstimate.twentyMin !== null && <span className="text-dim/70">/</span>}
              {ftpEstimate.twentyMin !== null && (
                <span>
                  {Math.round(ftpEstimate.twentyMin)} W (20 min)
                  <button
                    type="button"
                    onClick={() => void handleApplyFtp('twentyMin')}
                    disabled={applyingFtp !== null}
                    className="ml-2 rounded-[8px] border border-on/40 px-2 py-0.5 text-xs text-on hover:bg-on/10 disabled:opacity-50"
                  >
                    {applyingFtp === 'twentyMin'
                      ? 'Applying…'
                      : appliedFtp === Math.round(ftpEstimate.twentyMin)
                        ? 'Applied'
                        : 'Apply'}
                  </button>
                </span>
              )}
            </p>
          )}
        </section>
      )}
    </div>
  );
}
