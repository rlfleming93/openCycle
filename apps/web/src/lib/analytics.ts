export interface PowerZone {
  zone: 'Z1' | 'Z2' | 'Z3' | 'Z4' | 'Z5' | 'Z6';
  name: string;
  shortName: string;
  color: string;
  minPct: number;
  maxPct: number | null;
  minW: number;
  maxW: number | null;
}

export interface ZoneDistributionBucket extends PowerZone {
  seconds: number;
  pct: number;
}

export interface PeakEffort {
  windowS: number;
  label: string;
  watts: number | null;
}

const ZONE_DEFS: readonly {
  zone: PowerZone['zone'];
  name: string;
  shortName: string;
  color: string;
  minPct: number;
  maxPct: number | null;
}[] = [
  { zone: 'Z1', name: 'Active Recovery', shortName: 'Recovery', color: '#8c98b0', minPct: 0, maxPct: 55 },
  { zone: 'Z2', name: 'Endurance', shortName: 'Endurance', color: '#7fb2ff', minPct: 56, maxPct: 75 },
  { zone: 'Z3', name: 'Tempo', shortName: 'Tempo', color: '#5ee6a8', minPct: 76, maxPct: 90 },
  { zone: 'Z4', name: 'Lactate Threshold', shortName: 'Threshold', color: '#ffb35c', minPct: 91, maxPct: 105 },
  { zone: 'Z5', name: 'VO2 Max', shortName: 'VO2 Max', color: '#ff7a6b', minPct: 106, maxPct: 120 },
  { zone: 'Z6', name: 'Anaerobic', shortName: 'Anaerobic', color: '#f43f5e', minPct: 121, maxPct: null },
];

/** Coggan 6-zone power bands scaled to a rider's FTP in watts. */
export function powerZonesForFtp(ftpW: number): PowerZone[] {
  const safeFtp = Math.max(50, ftpW);
  return ZONE_DEFS.map((def, idx) => {
    const prevMaxW = idx === 0 ? 0 : Math.round((safeFtp * ZONE_DEFS[idx - 1]!.maxPct!) / 100);
    const minW = idx === 0 ? 0 : prevMaxW + 1;
    const maxW = def.maxPct === null ? null : Math.round((safeFtp * def.maxPct) / 100);
    return {
      ...def,
      minW,
      maxW,
    };
  });
}

/** Hex color for a %FTP value (used for SVG workout previews & zone bars). */
export function zoneColorHex(pctOfFtp: number): string {
  if (pctOfFtp > 120) return '#f43f5e';
  if (pctOfFtp > 105) return '#ff7a6b';
  if (pctOfFtp >= 91) return '#ffb35c';
  if (pctOfFtp >= 76) return '#5ee6a8';
  if (pctOfFtp >= 56) return '#7fb2ff';
  return '#8c98b0';
}

/**
 * Time-in-zone breakdown from 1 Hz power samples against the rider's FTP.
 * Each sample represents 1 second (matching the recorder's 1 Hz tick).
 */
export function computeZoneDistribution(
  samples: readonly { powerW: number }[],
  ftpW: number,
): ZoneDistributionBucket[] {
  const zones = powerZonesForFtp(ftpW);
  const counts = [0, 0, 0, 0, 0, 0];
  const safeFtp = Math.max(50, ftpW);

  for (const sample of samples) {
    const pct = (Math.max(0, sample.powerW) / safeFtp) * 100;
    let idx = 0;
    if (pct > 120) idx = 5;
    else if (pct > 105) idx = 4;
    else if (pct > 90) idx = 3;
    else if (pct > 75) idx = 2;
    else if (pct > 55) idx = 1;
    counts[idx] = (counts[idx] ?? 0) + 1;
  }

  const total = samples.length;
  return zones.map((zone, i) => ({
    ...zone,
    seconds: counts[i] ?? 0,
    pct: total > 0 ? ((counts[i] ?? 0) / total) * 100 : 0,
  }));
}

const DEFAULT_EFFORT_WINDOWS: readonly { windowS: number; label: string }[] = [
  { windowS: 5, label: '5s' },
  { windowS: 60, label: '1m' },
  { windowS: 300, label: '5m' },
  { windowS: 1200, label: '20m' },
];

/**
 * Maximum rolling average power (watts) across standard effort durations.
 * Assumes 1 Hz samples; returns null for windows longer than the ride.
 */
export function computePeakPowers(
  samples: readonly { powerW: number }[],
  windows: readonly { windowS: number; label: string }[] = DEFAULT_EFFORT_WINDOWS,
): PeakEffort[] {
  const n = samples.length;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    prefix[i + 1] = prefix[i]! + Math.max(0, samples[i]!.powerW);
  }

  return windows.map(({ windowS, label }) => {
    if (n < windowS || windowS <= 0) {
      return { windowS, label, watts: null };
    }
    let best = 0;
    for (let i = windowS; i <= n; i++) {
      const avg = (prefix[i]! - prefix[i - windowS]!) / windowS;
      if (avg > best) best = avg;
    }
    return { windowS, label, watts: Math.round(best) };
  });
}

/** Compact duration label: `45m`, `1h 15m`, `30s`. */
export function fmtDurationShort(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}
