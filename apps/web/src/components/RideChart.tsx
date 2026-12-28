import { useMemo, useState } from 'react';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from 'recharts';

/**
 * One ride sample as charted. Compatible with RideSample (including optional ERG targetW).
 */
export interface RideChartSample {
  ts: number;
  powerW: number;
  cadenceRpm?: number | null;
  hrBpm?: number | null;
  targetW?: number | null;
}

interface Point {
  min: number;
  power: number;
  target: number | null;
  hr: number | null;
  cadence: number | null;
}

const POWER_COLOR = '#5ee6a8';
const TARGET_COLOR = '#ffb35c';
const HR_COLOR = '#ff6b6b';
const CADENCE_COLOR = '#7fb2ff';
const GRID_COLOR = '#111a2b';
const AXIS_COLOR = '#8b97ad';
const TICK_COLOR = '#8b97ad';

const SERIES_LABELS: Record<string, string> = {
  power: 'Power (W)',
  target: 'ERG Target (W)',
  hr: 'HR (bpm)',
  cadence: 'Cadence (rpm)',
};

function formatMin(min: number): string {
  if (!Number.isFinite(min)) return '0:00';
  const total = Math.max(0, Math.round(min * 60));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function RideTooltip({ active, payload, label }: Partial<TooltipContentProps<number, string>>) {
  if (!active || payload === undefined || payload.length === 0) return null;
  return (
    <div className="rounded-[10px] border border-line bg-void/95 px-3 py-2 text-sm shadow-lg backdrop-blur-md">
      <p className="mb-1 font-mono text-xs text-dim">{formatMin(Number(label ?? 0))}</p>
      {payload.map((entry) => {
        if (typeof entry.value !== 'number' || !Number.isFinite(entry.value)) return null;
        const name = SERIES_LABELS[String(entry.name ?? '')] ?? String(entry.name ?? '');
        return (
          <p key={name} className="flex items-center gap-2 text-ink">
            <span
              className="inline-block h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: entry.color ?? POWER_COLOR }}
            />
            <span className="text-dim">{name}</span>
            <span className="ml-auto font-mono tabular-nums">{Math.round(entry.value)}</span>
          </p>
        );
      })}
    </div>
  );
}

const MAX_POINTS = 2000;

function downsample(points: Point[]): Point[] {
  if (points.length <= MAX_POINTS) return points;
  const bucketSize = Math.ceil(points.length / MAX_POINTS);
  const out: Point[] = [];
  for (let i = 0; i < points.length; i += bucketSize) {
    const bucket = points.slice(i, i + bucketSize);
    const hrVals = bucket.filter((p): p is Point & { hr: number } => p.hr !== null);
    const cadVals = bucket.filter((p): p is Point & { cadence: number } => p.cadence !== null);
    const tgtVals = bucket.filter((p): p is Point & { target: number } => p.target !== null);
    out.push({
      min: bucket[0]!.min,
      power: bucket.reduce((sum, p) => sum + p.power, 0) / bucket.length,
      target: tgtVals.length > 0 ? tgtVals.reduce((sum, p) => sum + p.target, 0) / tgtVals.length : null,
      hr: hrVals.length > 0 ? hrVals.reduce((sum, p) => sum + p.hr, 0) / hrVals.length : null,
      cadence: cadVals.length > 0 ? cadVals.reduce((sum, p) => sum + p.cadence, 0) / cadVals.length : null,
    });
  }
  return out;
}

/**
 * Power / ERG Target / HR / Cadence over elapsed time with series toggles.
 */
export function RideChart({ samples, height = 340 }: { samples: RideChartSample[]; height?: number }) {
  const [showTarget, setShowTarget] = useState(true);
  const [showHr, setShowHr] = useState(true);
  const [showCadence, setShowCadence] = useState(true);

  const { points, hasTarget, hasHr } = useMemo(() => {
    const t0 = samples[0]?.ts ?? 0;
    let foundTarget = false;
    let foundHr = false;
    const mapped = samples.map((sample) => {
      const target = sample.targetW ?? null;
      const hr = sample.hrBpm ?? null;
      if (target !== null && target > 0) foundTarget = true;
      if (hr !== null && hr > 0) foundHr = true;
      return {
        min: Math.max(0, (sample.ts - t0) / 60_000),
        power: sample.powerW,
        target,
        hr,
        cadence: sample.cadenceRpm ?? null,
      };
    });
    return { points: downsample(mapped), hasTarget: foundTarget, hasHr: foundHr };
  }, [samples]);

  if (points.length === 0) {
    return (
      <div className="flex h-64 items-center justify-center rounded-[14px] border border-line bg-panel text-sm text-dim">
        No samples to chart.
      </div>
    );
  }

  return (
    <div className="oc-card rounded-[16px] p-4">
      <div className="mb-3 flex flex-wrap items-center justify-end gap-2 text-xs">
        {hasTarget && (
          <button
            type="button"
            onClick={() => setShowTarget((v) => !v)}
            className={`rounded-full border px-2.5 py-0.5 transition-colors ${
              showTarget ? 'border-over/50 bg-over/15 text-over' : 'border-line text-dim'
            }`}
          >
            ERG Target
          </button>
        )}
        {hasHr && (
          <button
            type="button"
            onClick={() => setShowHr((v) => !v)}
            className={`rounded-full border px-2.5 py-0.5 transition-colors ${
              showHr ? 'border-danger/50 bg-danger/15 text-danger' : 'border-line text-dim'
            }`}
          >
            Heart Rate
          </button>
        )}
        <button
          type="button"
          onClick={() => setShowCadence((v) => !v)}
          className={`rounded-full border px-2.5 py-0.5 transition-colors ${
            showCadence ? 'border-under/50 bg-under/15 text-under' : 'border-line text-dim'
          }`}
        >
          Cadence
        </button>
      </div>
      <div className="w-full" style={{ height }}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={points} margin={{ top: 8, right: 8, bottom: 4, left: 0 }}>
            <CartesianGrid stroke={GRID_COLOR} strokeDasharray="3 3" />
            <XAxis
              dataKey="min"
              type="number"
              tickFormatter={formatMin}
              stroke={AXIS_COLOR}
              tick={{ fill: TICK_COLOR, fontSize: 12 }}
              tickLine={false}
            />
            <YAxis
              yAxisId="power"
              width={48}
              stroke={AXIS_COLOR}
              tick={{ fill: TICK_COLOR, fontSize: 12 }}
              tickLine={false}
              tickFormatter={(value) => String(value)}
            />
            <YAxis
              yAxisId="body"
              orientation="right"
              width={48}
              stroke={AXIS_COLOR}
              tick={{ fill: TICK_COLOR, fontSize: 12 }}
              tickLine={false}
              tickFormatter={(value) => String(value)}
            />
            <Tooltip content={<RideTooltip />} cursor={{ stroke: AXIS_COLOR, strokeDasharray: '3 3' }} />
            <Legend
              verticalAlign="top"
              height={28}
              wrapperStyle={{ fontSize: 12 }}
              formatter={(value) => SERIES_LABELS[String(value)] ?? String(value)}
            />
            {hasTarget && showTarget && (
              <Line
                yAxisId="power"
                type="stepAfter"
                dataKey="target"
                stroke={TARGET_COLOR}
                strokeWidth={1.75}
                strokeDasharray="5 4"
                dot={false}
                isAnimationActive={false}
              />
            )}
            <Line
              yAxisId="power"
              type="monotone"
              dataKey="power"
              stroke={POWER_COLOR}
              strokeWidth={2}
              dot={false}
              isAnimationActive={false}
            />
            {hasHr && showHr && (
              <Line
                yAxisId="body"
                type="monotone"
                dataKey="hr"
                stroke={HR_COLOR}
                strokeWidth={1.75}
                dot={false}
                isAnimationActive={false}
              />
            )}
            {showCadence && (
              <Line
                yAxisId="body"
                type="monotone"
                dataKey="cadence"
                stroke={CADENCE_COLOR}
                strokeWidth={1.5}
                dot={false}
                isAnimationActive={false}
              />
            )}
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
