import { describe, expect, it } from 'vitest';

import { computePeakPowers, computeZoneDistribution, fmtDurationShort, powerZonesForFtp } from './analytics.js';

describe('powerZonesForFtp', () => {
  it('produces 6 contiguous non-overlapping watt bands for a given FTP', () => {
    const zones = powerZonesForFtp(275);
    expect(zones).toHaveLength(6);
    expect(zones[0]?.minW).toBe(0);
    for (let i = 1; i < zones.length; i++) {
      expect(zones[i]!.minW).toBe(zones[i - 1]!.maxW! + 1);
    }
    expect(zones[5]?.maxW).toBeNull();
  });
});

describe('computeZoneDistribution', () => {
  it('assigns samples accurately across Z1..Z6 and sums to 100%', () => {
    const ftpW = 200;
    const samples = [
      { powerW: 80 }, // 40% -> Z1
      { powerW: 130 }, // 65% -> Z2
      { powerW: 165 }, // 82.5% -> Z3
      { powerW: 200 }, // 100% -> Z4
      { powerW: 230 }, // 115% -> Z5
      { powerW: 300 }, // 150% -> Z6
    ];
    const dist = computeZoneDistribution(samples, ftpW);
    expect(dist.map((b) => b.seconds)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(dist.reduce((s, b) => s + b.pct, 0)).toBeCloseTo(100, 5);
  });
});

describe('computePeakPowers', () => {
  it('finds exact maximum rolling averages and returns null for windows longer than the ride', () => {
    const samples = [
      ...Array.from({ length: 10 }, () => ({ powerW: 150 })),
      ...Array.from({ length: 5 }, () => ({ powerW: 400 })),
      ...Array.from({ length: 45 }, () => ({ powerW: 200 })),
    ]; // 60 samples total
    const peaks = computePeakPowers(samples);
    expect(peaks.find((p) => p.label === '5s')?.watts).toBe(400);
    // 60s average = (10*150 + 5*400 + 45*200)/60 = (1500+2000+9000)/60 = 208.33 -> 208
    expect(peaks.find((p) => p.label === '1m')?.watts).toBe(208);
    expect(peaks.find((p) => p.label === '5m')?.watts).toBeNull();
    expect(peaks.find((p) => p.label === '20m')?.watts).toBeNull();
  });
});

describe('fmtDurationShort', () => {
  it('formats seconds, minutes, and hours cleanly', () => {
    expect(fmtDurationShort(45)).toBe('45s');
    expect(fmtDurationShort(2700)).toBe('45m');
    expect(fmtDurationShort(3600)).toBe('1h');
    expect(fmtDurationShort(4500)).toBe('1h 15m');
  });
});
