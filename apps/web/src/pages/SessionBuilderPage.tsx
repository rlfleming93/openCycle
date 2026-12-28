import { useEffect, useMemo, useRef, useState } from 'react';

import { Link, useNavigate } from 'react-router-dom';

import type { DeviceInfo, DeviceSample, GarminLoginStatus, RiderProfile, RiderStart } from '@opencycle/shared';

import { previewRideAudio } from '../game/audio.js';
import { fmtDurationShort, zoneColorHex } from '../lib/analytics.js';
import {
  getGarminLogin,
  importZwo,
  listDevices,
  listProfiles,
  listWorkouts,
  startSession,
  type WorkoutListItem,
  type WorkoutPreviewBar,
} from '../lib/api.js';
import { identityColor } from '../lib/identity.js';
import { useAppStore, type AudioMode } from '../store.js';

type ListedDevice = DeviceInfo & { riderId?: string };

interface RiderRow {
  key: number;
  profileId: string;
  trainerId: string;
  hrmId: string;
  workoutId: string;
  workoutQuery: string;
  tagFilter: string;
}

const LAST_SESSION_KEY = 'opencycle.lastSession';

interface SavedSessionPref {
  riders: { profileId: string; workoutId: string }[];
}

function loadSavedPref(): SavedSessionPref | null {
  try {
    const raw = localStorage.getItem(LAST_SESSION_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as SavedSessionPref;
    return Array.isArray(parsed?.riders) ? parsed : null;
  } catch {
    return null;
  }
}

function saveSessionPref(rows: RiderRow[]) {
  try {
    const pref: SavedSessionPref = {
      riders: rows.map((r) => ({ profileId: r.profileId, workoutId: r.workoutId })),
    };
    localStorage.setItem(LAST_SESSION_KEY, JSON.stringify(pref));
  } catch {
    // ignore storage errors
  }
}

const selectClass =
  'w-full rounded-[8px] border border-line bg-deep px-3 py-2 text-sm text-ink focus:border-on focus:outline-none';

function DeviceStatusChip({
  kind,
  deviceId,
  status,
  message,
  sample,
}: {
  kind: 'trainer' | 'hrm';
  deviceId: string;
  status: string | undefined;
  message: string | undefined;
  sample: DeviceSample | undefined;
}) {
  if (deviceId === '') return null;
  const connected = status === 'connected' || status === 'controlAcquired';
  const connecting = status === 'connecting';
  const failed = status === 'disconnected' || status === 'error' || status === 'controlLost';
  const prefix = kind === 'hrm' ? '♥ HRM' : 'Trainer';
  const liveReadout =
    connected && sample !== undefined
      ? kind === 'hrm' && sample.hrBpm !== undefined
        ? `${Math.round(sample.hrBpm)} bpm`
        : kind === 'trainer' && sample.powerW !== undefined
          ? `${Math.round(sample.powerW)} W`
          : null
      : null;

  const label = connected
    ? liveReadout !== null
      ? `${prefix} · ${liveReadout}`
      : `${prefix} connected`
    : connecting
      ? `${prefix} · ${message ?? 'Connecting…'}`
      : failed
        ? `${prefix} · ${message ?? (status === 'error' ? 'Error' : 'Disconnected')}`
        : `${prefix} · ${message ?? (kind === 'hrm' ? 'Standby' : 'Wake by pedaling')}`;

  const className = connected
    ? 'border-on/50 bg-on/15 text-on font-medium'
    : connecting
      ? 'border-under/45 bg-under/12 text-under'
      : failed
        ? 'border-danger/45 bg-danger/12 text-danger'
        : 'border-line bg-deep/80 text-dim';

  return (
    <span
      aria-live="polite"
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs tabular-nums ${className}`}
    >
      <span
        aria-hidden="true"
        className={`h-1.5 w-1.5 rounded-full ${
          connected
            ? 'bg-on shadow-[0_0_6px_rgb(94_230_168/0.8)]'
            : connecting
              ? 'animate-pulse bg-under'
              : failed
                ? 'bg-danger'
                : 'bg-dim/55'
        }`}
      />
      {label}
    </span>
  );
}

/** Mini color-coded SVG power-zone silhouette for a workout card. */
function WorkoutSilhouette({ bars, height = 38 }: { bars: WorkoutPreviewBar[]; height?: number }) {
  if (bars.length === 0) {
    return (
      <div className="flex items-center justify-center rounded-[6px] bg-void/60 text-[11px] text-dim" style={{ height }}>
        Free power
      </div>
    );
  }
  const toPct = (v: number) => (v <= 3 ? v * 100 : v);
  const totalS = Math.max(
    1,
    bars.reduce((sum, b) => sum + b.durationS, 0),
  );
  const maxPct = Math.max(115, ...bars.flatMap((b) => [toPct(b.startPct), toPct(b.endPct)]));
  const W = 200;
  const H = 40;
  let x = 0;

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      className="w-full rounded-[6px] bg-void/70"
      style={{ height }}
      aria-hidden="true"
    >
      {/* 100% FTP reference hairline */}
      <line
        x1={0}
        x2={W}
        y1={H - (100 / maxPct) * (H - 4)}
        y2={H - (100 / maxPct) * (H - 4)}
        stroke="rgb(255 255 255 / 0.14)"
        strokeWidth={0.75}
        strokeDasharray="3 3"
      />
      {bars.map((bar, i) => {
        const w = Math.max(1.2, (bar.durationS / totalS) * W);
        const sPct = toPct(bar.startPct);
        const ePct = toPct(bar.endPct);
        const y1 = H - (Math.max(25, sPct) / maxPct) * (H - 4);
        const y2 = H - (Math.max(25, ePct) / maxPct) * (H - 4);
        const avgPct = (sPct + ePct) / 2;
        const fill = zoneColorHex(avgPct);
        const x0 = x;
        x += w;
        const x1 = Math.max(x0 + 0.6, x - 0.5);
        return (
          <polygon
            key={i}
            points={`${x0.toFixed(1)},${H} ${x0.toFixed(1)},${y1.toFixed(1)} ${x1.toFixed(1)},${y2.toFixed(1)} ${x1.toFixed(1)},${H}`}
            fill={fill}
            opacity={bar.kind === 'launch' || bar.kind === 'approach' ? 0.72 : 0.92}
          />
        );
      })}
    </svg>
  );
}

function GarminMiniBadge({ status }: { status: GarminLoginStatus | undefined }) {
  if (status === undefined) return null;
  const health = status.health ?? (status.hasLogin ? 'connected' : 'missing');
  if (health === 'connected' || health === 'expiring') {
    return (
      <span
        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
          health === 'expiring'
            ? 'border-over/40 bg-over/10 text-over'
            : 'border-on/35 bg-on/10 text-on'
        }`}
        title={status.accountName ? `Garmin connected (${status.accountName})` : 'Garmin auto-upload ready'}
      >
        <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${health === 'expiring' ? 'bg-over' : 'bg-on'}`} />
        Garmin Ready
      </span>
    );
  }
  return (
    <Link
      to="/profiles"
      onClick={(e) => e.stopPropagation()}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium hover:brightness-125 ${
        health === 'expired'
          ? 'border-danger/45 bg-danger/12 text-danger'
          : 'border-over/35 bg-over/10 text-over'
      }`}
      title="Open Profiles to sign in to Garmin Connect"
    >
      <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${health === 'expired' ? 'bg-danger' : 'bg-over'}`} />
      {health === 'expired' ? 'Garmin Expired' : 'Connect Garmin'}
    </Link>
  );
}

export default function SessionBuilderPage() {
  const navigate = useNavigate();
  const nextKey = useRef(1);
  const spaceGame = useAppStore((s) => s.spaceGame);
  const setSpaceGame = useAppStore((s) => s.setSpaceGame);
  const audioMode = useAppStore((s) => s.audioMode);
  const setAudioMode = useAppStore((s) => s.setAudioMode);
  const audioVolume = useAppStore((s) => s.audioVolume);
  const deviceStatus = useAppStore((s) => s.deviceStatus);
  const deviceStatusMessage = useAppStore((s) => s.deviceStatusMessage);
  const deviceSamples = useAppStore((s) => s.deviceSamples);

  const [profiles, setProfiles] = useState<RiderProfile[]>([]);
  const [devices, setDevices] = useState<ListedDevice[]>([]);
  const [workouts, setWorkouts] = useState<WorkoutListItem[]>([]);
  const [garminByRider, setGarminByRider] = useState<Record<string, GarminLoginStatus>>({});
  const [rows, setRows] = useState<RiderRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [uploadingKey, setUploadingKey] = useState<number | null>(null);
  const [lastImport, setLastImport] = useState<{ key: number; name: string } | null>(null);
  const [profilesLoaded, setProfilesLoaded] = useState(false);
  const [editingHardwareKey, setEditingHardwareKey] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const [ps, ds, ws] = await Promise.all([listProfiles(), listDevices(), listWorkouts()]);
        if (cancelled) return;
        setProfiles(ps);
        setProfilesLoaded(true);
        setDevices(ds);
        setWorkouts(ws);
        setError(null);

        // Fetch live Garmin login status for each profile in parallel.
        void Promise.all(
          ps.map(async (p) => {
            try {
              const st = await getGarminLogin(p.id);
              if (!cancelled) {
                setGarminByRider((prev) => ({ ...prev, [p.id]: st }));
              }
            } catch {
              // ignore individual Garmin probe failures
            }
          }),
        );

        // Auto-seed launchpad rows from saved preferences or assigned trainers.
        const saved = loadSavedPref();
        const usedTrainers = new Set<string>();
        const usedHrms = new Set<string>();
        const buildRow = (profileId: string, workoutId = ''): RiderRow => {
          const trainer = ds.find((d) => d.kind === 'trainer' && d.riderId === profileId && !usedTrainers.has(d.id));
          const hrm = ds.find((d) => d.kind === 'hrm' && d.riderId === profileId && !usedHrms.has(d.id));
          if (trainer) usedTrainers.add(trainer.id);
          if (hrm) usedHrms.add(hrm.id);
          const validWorkout = workoutId !== '' && ws.some((w) => w.id === workoutId) ? workoutId : '';
          return {
            key: nextKey.current++,
            profileId,
            trainerId: trainer?.id ?? '',
            hrmId: hrm?.id ?? '',
            workoutId: validWorkout,
            workoutQuery: '',
            tagFilter: 'all',
          };
        };

        let initialRows: RiderRow[] = [];
        if (saved !== null) {
          for (const item of saved.riders) {
            if (ps.some((p) => p.id === item.profileId)) {
              initialRows.push(buildRow(item.profileId, item.workoutId));
            }
          }
        }
        if (initialRows.length === 0 && ps.length > 0) {
          const assignedProfiles = ps.filter((p) => ds.some((d) => d.kind === 'trainer' && d.riderId === p.id));
          const pick = assignedProfiles.length > 0 ? assignedProfiles : [ps[0]!];
          initialRows = pick.map((p) => buildRow(p.id));
        }
        setRows(initialRows);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const trainers = useMemo(() => devices.filter((d) => d.kind === 'trainer'), [devices]);
  const hrms = useMemo(() => devices.filter((d) => d.kind === 'hrm'), [devices]);

  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const w of workouts) {
      for (const t of w.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([tag]) => tag);
  }, [workouts]);

  function toggleRiderInSession(profile: RiderProfile) {
    setRows((current) => {
      const existing = current.find((r) => r.profileId === profile.id);
      if (existing !== undefined) {
        return current.filter((r) => r.profileId !== profile.id);
      }
      const usedTrainers = new Set(current.map((r) => r.trainerId));
      const usedHrms = new Set(current.map((r) => r.hrmId));
      const assignedTrainer = trainers.find((t) => t.riderId === profile.id && !usedTrainers.has(t.id));
      const fallbackTrainer = trainers.find((t) => !usedTrainers.has(t.id));
      const assignedHrm = hrms.find((h) => h.riderId === profile.id && !usedHrms.has(h.id));
      const sharedWorkoutId = current[0]?.workoutId ?? '';
      return [
        ...current,
        {
          key: nextKey.current++,
          profileId: profile.id,
          trainerId: assignedTrainer?.id ?? fallbackTrainer?.id ?? '',
          hrmId: assignedHrm?.id ?? '',
          workoutId: sharedWorkoutId,
          workoutQuery: '',
          tagFilter: 'all',
        },
      ];
    });
  }

  function patchRow(key: number, patch: Partial<Omit<RiderRow, 'key'>>) {
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }

  function applyWorkoutToAll(workoutId: string) {
    setRows((rs) => rs.map((r) => ({ ...r, workoutId })));
  }

  function trainerOptions(row: RiderRow): ListedDevice[] {
    const usedElsewhere = new Set(rows.filter((r) => r.key !== row.key).map((r) => r.trainerId));
    const available = trainers.filter((t) => !usedElsewhere.has(t.id));
    const free = available.filter((t) => t.riderId === undefined || t.riderId === row.profileId);
    const rest = available.filter((t) => t.riderId !== undefined && t.riderId !== row.profileId);
    return [...free, ...rest];
  }

  function hrmOptions(row: RiderRow): ListedDevice[] {
    const usedElsewhere = new Set(rows.filter((r) => r.key !== row.key).map((r) => r.hrmId));
    return hrms.filter((h) => !usedElsewhere.has(h.id));
  }

  function profileName(id: string): string {
    return profiles.find((p) => p.id === id)?.name ?? 'another rider';
  }

  function filteredWorkouts(row: RiderRow): WorkoutListItem[] {
    const q = row.workoutQuery.trim().toLowerCase();
    return workouts.filter((w) => {
      if (row.tagFilter === 'import' && w.source !== 'import') return false;
      if (row.tagFilter !== 'all' && row.tagFilter !== 'import' && !w.tags.includes(row.tagFilter)) return false;
      if (q === '') return true;
      return (
        w.name.toLowerCase().includes(q) ||
        w.description.toLowerCase().includes(q) ||
        w.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }

  async function handleZwoFile(rowKey: number, file: File | undefined) {
    if (file === undefined) return;
    setUploadingKey(rowKey);
    setError(null);
    setLastImport(null);
    try {
      const xml = await file.text();
      const imported = await importZwo(xml);
      setWorkouts(await listWorkouts());
      patchRow(rowKey, { workoutId: imported.id, workoutQuery: '', tagFilter: 'all' });
      setLastImport({ key: rowKey, name: imported.name });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingKey(null);
    }
  }

  const ready = rows.length > 0 && rows.every((r) => r.profileId !== '' && r.trainerId !== '');
  const trainerNeedsConnection = rows.some(
    (row) =>
      row.trainerId !== '' &&
      deviceStatus[row.trainerId] !== 'connected' &&
      deviceStatus[row.trainerId] !== 'controlAcquired',
  );

  async function handleStart() {
    if (!ready) return;
    setStarting(true);
    setError(null);
    saveSessionPref(rows);
    const riders: RiderStart[] = rows.map((r) => ({
      profileId: r.profileId,
      trainerId: r.trainerId,
      ...(r.hrmId !== '' ? { hrmId: r.hrmId } : {}),
      ...(r.workoutId !== '' ? { workoutId: r.workoutId } : {}),
    }));
    try {
      await startSession(riders);
      navigate('/');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStarting(false);
    }
  }

  const selectedNames = rows
    .map((r) => profiles.find((p) => p.id === r.profileId)?.name)
    .filter((n): n is string => n !== undefined);

  return (
    <div className="mx-auto max-w-6xl animate-page-in px-6 py-8">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-4xl font-bold uppercase tracking-[0.06em] text-ink">Launch Ride</h1>
          <p className="mt-1 text-sm text-dim">
            Tap riders to join the flight, choose a workout profile, and launch.
          </p>
        </div>
        {rows.length > 0 && (
          <button
            type="button"
            onClick={() => void handleStart()}
            disabled={!ready || starting}
            className="hidden rounded-[10px] bg-on px-6 py-2.5 font-display text-base font-bold uppercase tracking-[0.08em] text-void shadow-[0_0_24px_rgb(94_230_168/0.28)] hover:bg-on/90 disabled:opacity-40 sm:inline-flex"
          >
            {starting
              ? 'Launching…'
              : selectedNames.length > 0
                ? `Launch · ${selectedNames.join(' & ')}`
                : 'Launch session'}
          </button>
        )}
      </div>

      {error !== null && (
        <p className="mb-4 rounded-[10px] border border-danger/40 bg-danger/10 px-4 py-2.5 text-sm text-danger">
          {error}
        </p>
      )}

      {profilesLoaded && profiles.length === 0 && (
        <div className="mb-6 rounded-[12px] border border-under/40 bg-under/10 px-4 py-3 text-sm text-under">
          No riders are set up yet.{' '}
          <Link to="/welcome" className="font-medium underline hover:text-ink">
            Set up a rider
          </Link>{' '}
          before you start a session.
        </div>
      )}

      {trainers.length === 0 && (
        <div className="mb-6 rounded-[12px] border border-over/40 bg-over/10 px-4 py-3 text-sm text-over">
          No trainers paired yet.{' '}
          <Link to="/devices" className="underline hover:text-ink">
            Pair trainers on the Devices page
          </Link>{' '}
          to start a session.
        </div>
      )}

      {/* 1-Tap Rider Launchpad */}
      {profiles.length > 0 && (
        <section className="mb-6">
          <div className="mb-2.5 flex items-center justify-between">
            <h2 className="font-display text-xs font-semibold uppercase tracking-[0.12em] text-dim">
              1 · Select Riders
            </h2>
            <span className="text-xs text-dim">
              {rows.length} {rows.length === 1 ? 'rider' : 'riders'} riding together
            </span>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {profiles.map((profile, idx) => {
              const activeRow = rows.find((r) => r.profileId === profile.id);
              const selected = activeRow !== undefined;
              const accent = identityColor(idx);
              const assignedTrainer = trainers.find((t) => t.riderId === profile.id);
              const assignedHrm = hrms.find((h) => h.riderId === profile.id);
              const trainerStatus = assignedTrainer !== undefined ? deviceStatus[assignedTrainer.id] : undefined;
              const trainerConnected = trainerStatus === 'connected' || trainerStatus === 'controlAcquired';
              const trainerSample = assignedTrainer !== undefined ? deviceSamples[assignedTrainer.id] : undefined;
              const hrmStatus = assignedHrm !== undefined ? deviceStatus[assignedHrm.id] : undefined;
              const hrmConnected = hrmStatus === 'connected';
              const hrmConnecting = hrmStatus === 'connecting';
              const hrmFailed = hrmStatus === 'disconnected' || hrmStatus === 'error';
              const hrmSample = assignedHrm !== undefined ? deviceSamples[assignedHrm.id] : undefined;
              const garminStatus = garminByRider[profile.id];

              return (
                <div
                  key={profile.id}
                  role="button"
                  tabIndex={0}
                  aria-pressed={selected}
                  onClick={() => toggleRiderInSession(profile)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      toggleRiderInSession(profile);
                    }
                  }}
                  className={`oc-card relative cursor-pointer overflow-hidden rounded-[14px] p-4 transition-all ${
                    selected
                      ? 'border-on/60 ring-1 ring-on/45'
                      : 'opacity-75 hover:border-ink/25 hover:opacity-100'
                  }`}
                >
                  <div
                    className="absolute inset-x-0 top-0 h-[3px]"
                    style={{ backgroundColor: selected ? accent : 'transparent' }}
                  />
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: accent }}
                        />
                        <span className="truncate font-display text-xl font-bold uppercase tracking-[0.05em] text-ink">
                          {profile.name}
                        </span>
                      </div>
                      <p className="mt-0.5 font-mono text-xs text-dim tabular-nums">
                        {profile.ftpW} W FTP · {(profile.ftpW / Math.max(30, profile.weightKg)).toFixed(2)} W/kg
                      </p>
                    </div>
                    <span
                      className={`shrink-0 rounded-full px-2.5 py-0.5 font-display text-xs font-semibold uppercase tracking-[0.08em] ${
                        selected ? 'bg-on text-void' : 'border border-line bg-deep text-dim'
                      }`}
                    >
                      {selected ? 'In flight' : 'Tap to add'}
                    </span>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-dim">
                    {assignedTrainer !== undefined ? (
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 tabular-nums ${
                          trainerConnected
                            ? 'border-on/40 bg-on/10 text-on'
                            : 'border-line/80 bg-deep text-dim'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${
                            trainerConnected ? 'bg-on shadow-[0_0_5px_rgb(94_230_168/0.8)]' : 'bg-dim/60'
                          }`}
                        />
                        {assignedTrainer.name}
                        {trainerConnected && trainerSample?.powerW !== undefined
                          ? ` · ${Math.round(trainerSample.powerW)} W`
                          : ''}
                      </span>
                    ) : (
                      <span className="rounded-full border border-over/35 bg-over/10 px-2 py-0.5 text-over">
                        No trainer assigned
                      </span>
                    )}
                    {assignedHrm !== undefined && (
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 tabular-nums ${
                          hrmConnected
                            ? 'border-on/40 bg-on/10 text-on'
                            : hrmConnecting
                              ? 'border-under/40 bg-under/10 text-under'
                              : hrmFailed
                                ? 'border-danger/40 bg-danger/10 text-danger'
                                : 'border-line/80 bg-deep text-dim'
                        }`}
                        title={`HRM status: ${hrmStatus ?? 'standby'}`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${
                            hrmConnected
                              ? 'bg-on shadow-[0_0_5px_rgb(94_230_168/0.8)]'
                              : hrmConnecting
                                ? 'animate-pulse bg-under'
                                : hrmFailed
                                  ? 'bg-danger'
                                  : 'bg-dim/55'
                          }`}
                        />
                        ♥ {assignedHrm.name}
                        {hrmConnected
                          ? hrmSample?.hrBpm !== undefined
                            ? ` · ${Math.round(hrmSample.hrBpm)} bpm`
                            : ' · Connected'
                          : hrmConnecting
                            ? ' · Connecting'
                            : hrmFailed
                              ? ' · Offline'
                              : ''}
                      </span>
                    )}
                    <GarminMiniBadge status={garminStatus} />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Per-rider Workout Picker + Hardware */}
      {rows.length > 0 && (
        <section className="space-y-5">
          <h2 className="font-display text-xs font-semibold uppercase tracking-[0.12em] text-dim">
            2 · Choose Workout & Hardware
          </h2>
          {rows.map((row, index) => {
            const profile = profiles.find((p) => p.id === row.profileId);
            const accent = identityColor(
              Math.max(
                0,
                profiles.findIndex((p) => p.id === row.profileId),
              ),
            );
            const selectedWorkout = workouts.find((w) => w.id === row.workoutId) ?? null;
            const visibleList = filteredWorkouts(row);
            const showHardware = editingHardwareKey === row.key || row.trainerId === '';
            const selectedTrainer = trainers.find((t) => t.id === row.trainerId);
            const selectedHrm = hrms.find((h) => h.id === row.hrmId);

            return (
              <div key={row.key} className="oc-card overflow-hidden rounded-[16px]">
                <div className="h-[2px] w-full" style={{ backgroundColor: accent }} />
                <div className="p-5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-3">
                      <h3 className="font-display text-2xl font-bold uppercase tracking-[0.06em] text-ink">
                        {profile?.name ?? `Rider ${index + 1}`}
                      </h3>
                      {profile !== undefined && (
                        <span className="rounded-full border border-line bg-deep px-2.5 py-0.5 font-mono text-xs text-dim tabular-nums">
                          FTP {profile.ftpW} W
                        </span>
                      )}
                      <DeviceStatusChip
                        kind="trainer"
                        deviceId={row.trainerId}
                        status={deviceStatus[row.trainerId]}
                        message={deviceStatusMessage[row.trainerId]}
                        sample={deviceSamples[row.trainerId]}
                      />
                      <DeviceStatusChip
                        kind="hrm"
                        deviceId={row.hrmId}
                        status={deviceStatus[row.hrmId]}
                        message={deviceStatusMessage[row.hrmId]}
                        sample={deviceSamples[row.hrmId]}
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setEditingHardwareKey(showHardware ? null : row.key)}
                        className="rounded-[8px] border border-line bg-deep/80 px-2.5 py-1 text-xs text-dim hover:text-ink"
                      >
                        {showHardware
                          ? 'Hide hardware'
                          : `Hardware: ${selectedTrainer?.name ?? 'Pick trainer'}${selectedHrm ? ` + ${selectedHrm.name}` : ''}`}
                      </button>
                      <label
                        className={`cursor-pointer rounded-[8px] border border-line bg-deep/80 px-2.5 py-1 text-xs text-dim hover:border-on/50 hover:text-on ${
                          uploadingKey === row.key ? 'opacity-50' : ''
                        }`}
                      >
                        {uploadingKey === row.key ? 'Importing…' : '+ Import .zwo'}
                        <input
                          type="file"
                          accept=".zwo,.xml,application/xml,text/xml"
                          className="hidden"
                          disabled={uploadingKey === row.key}
                          onChange={(e) => {
                            void handleZwoFile(row.key, e.target.files?.[0]);
                            e.target.value = '';
                          }}
                        />
                      </label>
                    </div>
                  </div>

                  {lastImport !== null && lastImport.key === row.key && (
                    <p className="mt-2 text-xs text-on">Imported workout “{lastImport.name}”.</p>
                  )}

                  {/* Collapsible Hardware Override Row */}
                  {showHardware && (
                    <div className="mt-4 grid grid-cols-1 gap-3 rounded-[12px] border border-line/70 bg-deep/60 p-3.5 md:grid-cols-2">
                      <label className="block">
                        <span className="mb-1 block text-xs uppercase tracking-wider text-dim">Trainer</span>
                        <select
                          className={selectClass}
                          value={row.trainerId}
                          onChange={(e) => patchRow(row.key, { trainerId: e.target.value })}
                        >
                          <option value="" disabled>
                            Select trainer…
                          </option>
                          {trainerOptions(row).map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.name === '' ? 'Unnamed trainer' : t.name}
                              {t.riderId !== undefined && t.riderId !== row.profileId
                                ? ` (assigned to ${profileName(t.riderId)})`
                                : ''}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-xs uppercase tracking-wider text-dim">
                          Heart rate strap (optional)
                        </span>
                        <select
                          className={selectClass}
                          value={row.hrmId}
                          onChange={(e) => patchRow(row.key, { hrmId: e.target.value })}
                        >
                          <option value="">None</option>
                          {hrmOptions(row).map((h) => (
                            <option key={h.id} value={h.id}>
                              {h.name === '' ? 'Unnamed strap' : h.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                  )}

                  {/* Selected Workout Spotlight Bar */}
                  <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-on/30 bg-on/[0.05] px-3.5 py-2.5">
                    <div className="min-w-0">
                      <p className="text-[11px] uppercase tracking-wider text-on/80">Selected workout</p>
                      <p className="truncate font-display text-lg font-semibold uppercase tracking-[0.04em] text-ink">
                        {selectedWorkout !== null ? selectedWorkout.name : 'Free Ride · Open Space Cruise'}
                      </p>
                      {selectedWorkout !== null && (
                        <p className="text-xs text-dim">
                          {fmtDurationShort(selectedWorkout.durationS)} · IF {selectedWorkout.estimatedIf.toFixed(2)} ·{' '}
                          {selectedWorkout.estimatedTss} TSS
                          {profile !== undefined &&
                            ` · Est. avg ${Math.round(profile.ftpW * selectedWorkout.estimatedIf)} W`}
                        </p>
                      )}
                    </div>
                    {rows.length > 1 && (
                      <button
                        type="button"
                        onClick={() => applyWorkoutToAll(row.workoutId)}
                        className="shrink-0 rounded-[8px] border border-on/40 bg-on/12 px-3 py-1 text-xs font-medium text-on hover:bg-on/20"
                      >
                        Sync workout to all riders
                      </button>
                    )}
                  </div>

                  {/* Filter pills + search */}
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <input
                      className="w-full rounded-[8px] border border-line bg-deep px-3 py-1.5 text-sm text-ink placeholder:text-dim/60 focus:border-on focus:outline-none sm:w-56"
                      placeholder="Filter workouts…"
                      value={row.workoutQuery}
                      onChange={(e) => patchRow(row.key, { workoutQuery: e.target.value })}
                    />
                    <div className="flex flex-wrap gap-1.5">
                      {['all', ...allTags, 'import'].map((tag) => {
                        const active = row.tagFilter === tag;
                        return (
                          <button
                            key={tag}
                            type="button"
                            onClick={() => patchRow(row.key, { tagFilter: tag })}
                            className={`rounded-full px-2.5 py-1 font-display text-xs uppercase tracking-[0.06em] transition-colors ${
                              active
                                ? 'bg-on/18 text-on shadow-[inset_0_0_0_1px_rgb(94_230_168/0.4)]'
                                : 'bg-deep/70 text-dim hover:bg-ink/10 hover:text-ink'
                            }`}
                          >
                            {tag}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Visual Workout Card Grid */}
                  <div className="mt-3 grid max-h-[300px] grid-cols-1 gap-2.5 overflow-y-auto pr-1 sm:grid-cols-2 lg:grid-cols-3">
                    {row.tagFilter === 'all' && row.workoutQuery.trim() === '' && (
                      <button
                        type="button"
                        onClick={() => patchRow(row.key, { workoutId: '' })}
                        className={`flex flex-col justify-between rounded-[12px] border p-3 text-left transition-all ${
                          row.workoutId === ''
                            ? 'border-on/60 bg-on/10 ring-1 ring-on/35'
                            : 'border-line/80 bg-deep/70 hover:border-ink/30'
                        }`}
                      >
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-display text-base font-semibold uppercase tracking-[0.04em] text-ink">
                              Free Ride
                            </span>
                            <span className="rounded-full bg-void/70 px-2 py-0.5 text-[10px] uppercase text-dim">
                              Open
                            </span>
                          </div>
                          <p className="mt-1 line-clamp-2 text-xs text-dim">
                            Cruise open space at your own wattage with no ERG target.
                          </p>
                        </div>
                        <div className="mt-2.5">
                          <WorkoutSilhouette bars={[]} height={32} />
                        </div>
                      </button>
                    )}

                    {visibleList.map((w) => {
                      const active = row.workoutId === w.id;
                      return (
                        <button
                          key={w.id}
                          type="button"
                          onClick={() => patchRow(row.key, { workoutId: w.id })}
                          className={`flex flex-col justify-between rounded-[12px] border p-3 text-left transition-all ${
                            active
                              ? 'border-on/60 bg-on/10 ring-1 ring-on/35'
                              : 'border-line/80 bg-deep/70 hover:border-ink/30'
                          }`}
                        >
                          <div>
                            <div className="flex items-start justify-between gap-2">
                              <span className="line-clamp-1 font-display text-base font-semibold uppercase tracking-[0.04em] text-ink">
                                {w.name}
                              </span>
                              <span className="shrink-0 font-mono text-[11px] text-dim tabular-nums">
                                {fmtDurationShort(w.durationS)}
                              </span>
                            </div>
                            <p className="mt-0.5 flex items-center gap-2 font-mono text-[11px] text-dim tabular-nums">
                              <span>IF {w.estimatedIf.toFixed(2)}</span>
                              <span>·</span>
                              <span>{w.estimatedTss} TSS</span>
                            </p>
                          </div>
                          <div className="mt-2">
                            <WorkoutSilhouette bars={w.bars} height={34} />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })}
        </section>
      )}

      {/* Cockpit Preferences + Launch Dock */}
      <section className="oc-card mt-6 rounded-[16px] p-5 max-sm:sticky max-sm:bottom-0 max-sm:z-20 max-sm:-mx-6 max-sm:rounded-none max-sm:border-x-0 max-sm:border-b-0 max-sm:bg-void/95 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <div className="flex flex-wrap items-center justify-between gap-5">
          <div className="flex flex-wrap items-center gap-6">
            <div>
              <span className="mb-1.5 block font-display text-xs uppercase tracking-[0.1em] text-dim">Space Voyage</span>
              <div className="flex w-fit overflow-hidden rounded-[8px] border border-line">
                <button
                  type="button"
                  aria-pressed={spaceGame}
                  onClick={() => setSpaceGame(true)}
                  className={`px-3.5 py-1.5 font-display text-xs uppercase tracking-[0.08em] ${
                    spaceGame ? 'bg-on font-semibold text-void' : 'bg-deep text-dim hover:text-ink'
                  }`}
                >
                  On
                </button>
                <button
                  type="button"
                  aria-pressed={!spaceGame}
                  onClick={() => setSpaceGame(false)}
                  className={`px-3.5 py-1.5 font-display text-xs uppercase tracking-[0.08em] ${
                    spaceGame ? 'bg-deep text-dim hover:text-ink' : 'bg-on font-semibold text-void'
                  }`}
                >
                  Off
                </button>
              </div>
            </div>

            <div>
              <span className="mb-1.5 block font-display text-xs uppercase tracking-[0.1em] text-dim">
                Cockpit Audio
              </span>
              <div className="flex w-fit overflow-hidden rounded-[8px] border border-line">
                {(
                  [
                    { id: 'cues', label: 'Cues' },
                    { id: 'full', label: 'Full FX' },
                    { id: 'muted', label: 'Muted' },
                  ] as { id: AudioMode; label: string }[]
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={audioMode === opt.id}
                    onClick={() => {
                      setAudioMode(opt.id);
                      if (opt.id !== 'muted') previewRideAudio(opt.id, audioVolume);
                    }}
                    className={`px-3 py-1.5 font-display text-xs uppercase tracking-[0.08em] ${
                      audioMode === opt.id ? 'bg-on font-semibold text-void' : 'bg-deep text-dim hover:text-ink'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex flex-col items-end gap-1 max-sm:w-full">
            <button
              type="button"
              onClick={() => void handleStart()}
              disabled={!ready || starting}
              className="w-full rounded-[10px] bg-on px-8 py-3 font-display text-lg font-bold uppercase tracking-[0.08em] text-void shadow-[0_0_28px_rgb(94_230_168/0.3)] hover:bg-on/90 disabled:opacity-40 sm:w-auto"
            >
              {starting
                ? 'Launching…'
                : selectedNames.length > 0
                  ? `Start session · ${selectedNames.join(' & ')}`
                  : 'Start session'}
            </button>
            {!ready && (
              <p className="text-xs text-dim">
                {rows.length === 0 ? 'Tap at least one rider above.' : 'Every selected rider needs a trainer.'}
              </p>
            )}
            {ready && trainerNeedsConnection && (
              <p className="text-xs text-under">Trainer on standby — spin the cranks to wake it.</p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
