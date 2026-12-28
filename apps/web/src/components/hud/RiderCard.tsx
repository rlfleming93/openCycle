import { crankTorqueNm } from '@opencycle/shared';
import type { SessionSnapshot, TelemetrySample } from '@opencycle/shared';

import { getEffortCue, getWorkoutCommand, pauseBannerText, type EffortCueState } from '../../game/feedback.js';
import {
  LEG_ON_TARGET_DISPLAY_S,
  fmtClock,
  legOnTargetPct,
  trailingAvgCadence,
  trailingAvgPower,
} from '../../game/hud.js';
import { identityColor } from '../../lib/identity.js';
import { targetRatioColor, zoneColor } from '../../lib/zones.js';
import { useAppStore } from '../../store.js';
import { CadenceDial, TorqueMeter } from './CadenceDial.js';

type Rider = SessionSnapshot['riders'][number];

const NO_SAMPLES: TelemetrySample[] = [];

/** Effort-cue states carry a glyph so color never stands alone. */
const STATE_GLYPH: Record<EffortCueState, string> = {
  unavailable: '…',
  stopped: '●',
  paused: '⏸',
  guard: '⟳',
  under: '▲',
  locked: '✓',
  over: '▼',
  free: '~',
};

const STATE_CLASS: Record<'neutral' | 'cool' | 'emerald' | 'amber', string> = {
  neutral: 'border-line text-dim',
  cool: 'border-under/55 text-under',
  emerald: 'border-on/55 text-on',
  amber: 'border-over/55 text-over',
};

/**
 * Compact 60-second rolling power sparkline so the rider can read steadiness
 * and interval response at a glance without leaving the cockpit.
 */
function PowerSparkline({
  telemetry,
  targetW,
  ftpW,
  color,
}: {
  telemetry: TelemetrySample[];
  targetW: number | null;
  ftpW: number;
  color: string;
}) {
  if (telemetry.length < 4) return null;
  const recent = telemetry.slice(-60);
  const maxVal = Math.max(ftpW * 1.25, targetW ? targetW * 1.2 : 0, ...recent.map((s) => s.powerW), 100);
  const W = 120;
  const H = 24;
  const pts = recent
    .map((s, idx) => {
      const x = (idx / Math.max(1, recent.length - 1)) * W;
      const y = H - (Math.max(0, s.powerW) / maxVal) * (H - 3) - 1.5;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const targetY = targetW !== null && targetW > 0 ? H - (targetW / maxVal) * (H - 3) - 1.5 : null;

  return (
    <svg
      aria-hidden="true"
      viewBox={`0 0 ${W} ${H}`}
      className="h-[clamp(18px,1.4vw,42px)] w-[clamp(76px,6.2vw,190px)] shrink-0 opacity-90"
    >
      {targetY !== null && (
        <line
          x1={0}
          x2={W}
          y1={targetY}
          y2={targetY}
          stroke="rgb(94 230 168 / 0.45)"
          strokeWidth={1}
          strokeDasharray="3 2"
        />
      )}
      <polyline fill="none" stroke={color} strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" points={pts} />
    </svg>
  );
}

/**
 * Ride card over the game canvas: who, how hard, target corridor, and what to do next.
 * Sizes are clamp()'d against vw so a 1080p TV at 3 m and a 4K wall read the same.
 */
export default function RiderCard({ rider, riderIndex }: { rider: Rider; riderIndex: number }) {
  const latest = useAppStore((state) => state.latest[rider.riderId]);
  const telemetry = useAppStore((state) => state.telemetry[rider.riderId]) ?? NO_SAMPLES;
  const deviceStatus = useAppStore((state) => state.deviceStatus);

  const avgPower = trailingAvgPower(telemetry);
  const avgCadence = trailingAvgCadence(telemetry);
  const torqueNm = crankTorqueNm(avgPower, avgCadence ?? 0);
  const paused = rider.state === 'paused';
  const trainerPaused = paused && rider.pauseReason === 'trainer';
  const hasTelemetry = telemetry.length > 0 && latest !== undefined;
  const accent = identityColor(riderIndex);

  const ratio = rider.targetW !== null && rider.targetW > 0 ? avgPower / rider.targetW : null;
  const powerColor =
    ratio !== null
      ? targetRatioColor(ratio)
      : zoneColor(rider.ftpW > 0 ? (avgPower / rider.ftpW) * 100 : 0);
  const trainerStatus = deviceStatus[rider.trainerId];
  const hrmStatus = rider.hrmId !== undefined ? deviceStatus[rider.hrmId] : undefined;
  const trainerOffline = trainerStatus === 'disconnected' || trainerStatus === 'error';
  const hrmOffline = hrmStatus === 'disconnected' || hrmStatus === 'error';

  const cue = getEffortCue({
    rider,
    trainerStatus,
    avgPowerW: hasTelemetry ? avgPower : null,
    cadenceRpm: hasTelemetry ? latest.cadenceRpm : null,
  });
  const command = getWorkoutCommand(rider);
  const [commandKey, ...commandRest] = command.primary.split(' ');
  const commandMeta = [
    command.remainingS === null ? null : fmtClock(command.remainingS),
    command.secondary,
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');
  const countdownUrgent = command.remainingS !== null && command.remainingS <= 10 && !paused;

  const currentLeg = rider.legIndex === null ? undefined : rider.legs?.[rider.legIndex];
  const showOnTarget =
    currentLeg?.objective === true && rider.legTargetedS >= LEG_ON_TARGET_DISPLAY_S;
  const onTargetPct = legOnTargetPct(rider.legTargetedS, rider.legOnTargetS);

  // Corridor gauge spans 0.75x .. 1.25x target; ±10% green zone is [30% .. 70%].
  const markerPct =
    ratio !== null ? Math.min(98, Math.max(2, ((ratio - 0.75) / 0.5) * 100)) : null;
  const markerColor =
    ratio === null ? 'bg-dim' : ratio > 1.1 ? 'bg-over' : ratio >= 0.9 ? 'bg-on' : 'bg-under';

  return (
    <section
      aria-label={`${rider.name} ride state`}
      className="oc-card w-full rounded-[14px] px-[clamp(14px,1.35vw,52px)] pb-[clamp(12px,1.04vw,40px)] pt-[clamp(12px,1.15vw,44px)] backdrop-blur-[12px]"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex min-w-0 items-center gap-[clamp(8px,0.62vw,24px)] text-[clamp(20px,1.5625vw,44px)] font-semibold text-ink">
          <span
            aria-hidden="true"
            className="h-[clamp(4px,0.31vw,10px)] w-[clamp(18px,1.35vw,48px)] shrink-0 rounded-[3px]"
            style={{ backgroundColor: accent }}
          />
          <span className="truncate">{rider.name}</span>
        </h2>
        <span
          className={`shrink-0 rounded-[8px] border-2 px-[clamp(6px,0.73vw,22px)] py-[clamp(1px,0.21vw,8px)] font-display text-[clamp(14px,1.25vw,38px)] font-bold uppercase tracking-[0.06em] ${STATE_CLASS[cue.tone]}`}
        >
          <span aria-hidden="true">{STATE_GLYPH[cue.state]}</span> {cue.instruction}
        </span>
      </div>

      {paused && (
        <div
          aria-live="polite"
          className={`mt-[clamp(6px,0.52vw,20px)] flex items-center gap-[clamp(6px,0.52vw,20px)] rounded-[8px] border px-[clamp(8px,0.73vw,24px)] py-[clamp(4px,0.42vw,14px)] font-display text-[clamp(12px,0.94vw,30px)] font-bold ${
            trainerPaused
              ? 'border-danger/50 bg-danger/10 text-danger'
              : 'border-over/50 bg-over/10 text-over'
          }`}
        >
          {trainerPaused && (
            <span
              aria-hidden="true"
              className="h-[clamp(6px,0.52vw,16px)] w-[clamp(6px,0.52vw,16px)] shrink-0 animate-pulse rounded-full bg-danger motion-reduce:animate-none"
            />
          )}
          <span>{pauseBannerText(rider)}</span>
        </div>
      )}

      <div className="mt-[clamp(4px,0.31vw,12px)] flex items-end gap-[clamp(10px,0.94vw,36px)]">
        <div
          className={`flex shrink-0 items-baseline font-display text-[clamp(96px,6.9vw,264px)] font-bold leading-[0.9] tabular-nums ${powerColor} ${paused ? 'opacity-40' : ''}`}
        >
          {Math.round(avgPower)}
          <span className="ml-[clamp(4px,0.31vw,14px)] text-[clamp(22px,2.08vw,80px)] text-dim">
            W
          </span>
        </div>
        <CadenceDial
          cadenceRpm={avgCadence}
          compact
          className={`w-[clamp(90px,7.3vw,224px)] shrink-0 ${paused ? 'opacity-40' : ''}`}
        />
        <TorqueMeter
          compact
          torqueNm={torqueNm}
          className={`min-w-0 flex-1 pb-[clamp(4px,0.42vw,14px)] ${paused ? 'opacity-40' : ''}`}
        />
      </div>

      {/* ±10% Target Power Corridor Gauge */}
      {markerPct !== null && (
        <div
          aria-hidden="true"
          className={`relative mt-[clamp(6px,0.48vw,16px)] h-[clamp(5px,0.38vw,10px)] w-full overflow-hidden rounded-full bg-ink/10 ${paused ? 'opacity-40' : ''}`}
        >
          {/* Green ±10% lock band (30%..70% of 0.75x..1.25x span) */}
          <div className="absolute inset-y-0 left-[30%] w-[40%] bg-on/25" />
          {/* Exact 100% target hairline */}
          <div className="absolute inset-y-0 left-1/2 w-[1.5px] -translate-x-1/2 bg-ink/45" />
          {/* Live power indicator pip */}
          <div
            className={`absolute top-1/2 h-[clamp(7px,0.52vw,14px)] w-[clamp(7px,0.52vw,14px)] -translate-x-1/2 -translate-y-1/2 rounded-full shadow-[0_0_8px_currentColor] transition-[left] duration-300 ease-out ${markerColor}`}
            style={{ left: `${markerPct}%` }}
          />
        </div>
      )}

      <div className="mt-[clamp(6px,0.52vw,20px)] flex items-baseline gap-[clamp(8px,0.73vw,28px)] font-display uppercase tracking-[0.06em]">
        <span className="shrink-0 text-[clamp(12px,0.94vw,30px)] text-dim">{commandKey}</span>
        <span className="min-w-0 truncate text-[clamp(22px,2.08vw,80px)] font-bold text-ink">
          {commandRest.join(' ')}
        </span>
        <span
          className={`shrink-0 text-[clamp(15px,1.354vw,44px)] tabular-nums ${
            countdownUrgent ? 'animate-pulse font-bold text-on' : 'text-over'
          }`}
        >
          {commandMeta}
        </span>
      </div>

      <div className="mt-[clamp(6px,0.52vw,20px)] flex items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-x-[clamp(14px,1.46vw,56px)] gap-y-1 font-display text-[clamp(15px,1.25vw,38px)] uppercase tracking-[0.06em] text-dim">
          <span>
            <span className="font-semibold tabular-nums text-ink">
              {latest?.hrBpm !== undefined ? latest.hrBpm : '—'}
            </span>{' '}
            bpm
          </span>
          {trainerOffline && <span className="text-danger">TRAINER OFFLINE</span>}
          {hrmOffline && <span className="text-over">HR OFFLINE</span>}
          {rider.biasPct !== 0 && (
            <span className="text-over">
              BIAS {rider.biasPct > 0 ? '+' : ''}
              {rider.biasPct}%
            </span>
          )}
          {showOnTarget && (
            <span className="text-on">
              ON TARGET <span className="font-semibold tabular-nums">{onTargetPct}%</span>
            </span>
          )}
        </div>
        <PowerSparkline telemetry={telemetry} targetW={rider.targetW} ftpW={rider.ftpW} color={accent} />
      </div>
    </section>
  );
}
