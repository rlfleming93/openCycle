import { useEffect, useRef } from 'react';

import type { LegKind, SessionEvent, SessionSnapshot } from '@opencycle/shared';

import { useAppStore, type AudioMode } from '../store.js';

/**
 * Zero-dependency Web Audio synthesizer for ride cues and space-voyage foley.
 *
 * Modes:
 *  - 'cues' (default): musical, restrained 3-2-1-GO interval chimes, survey
 *    lock triads, co-op beacons and arrival chords — tuned to sit cleanly over
 *    Spotify or YouTube Music.
 *  - 'full': cues plus hyperspace jump swells, afterburner ignition and raider
 *    detonation / warp-out foley.
 *  - 'muted': completely silent.
 */
class SoundEngine {
  private ctx: AudioContext | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private unlocked = false;

  unlock(): void {
    const ctx = this.ensureContext();
    if (ctx === null) return;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
    this.unlocked = true;
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (this.ctx !== null) return this.ctx;
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (Ctor === undefined) return null;
    try {
      this.ctx = new Ctor();
    } catch {
      return null;
    }
    return this.ctx;
  }

  private getNoiseBuffer(ctx: AudioContext): AudioBuffer {
    if (this.noiseBuffer !== null) return this.noiseBuffer;
    const length = ctx.sampleRate * 1.5;
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
    this.noiseBuffer = buffer;
    return buffer;
  }

  private tone(
    freq: number,
    durationS: number,
    gainPeak: number,
    opts: {
      type?: OscillatorType;
      delayS?: number;
      freqEnd?: number;
      attackS?: number;
    } = {},
  ): void {
    const ctx = this.ensureContext();
    if (ctx === null || ctx.state === 'suspended') return;
    const now = ctx.currentTime + (opts.delayS ?? 0);
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = opts.type ?? 'sine';
    osc.frequency.setValueAtTime(freq, now);
    if (opts.freqEnd !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, opts.freqEnd), now + durationS);
    }
    const attack = opts.attackS ?? 0.008;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(Math.max(0.0002, gainPeak), now + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationS);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + durationS + 0.02);
  }

  private noiseBurst(durationS: number, gainPeak: number, cutoffStart: number, cutoffEnd: number, delayS = 0): void {
    const ctx = this.ensureContext();
    if (ctx === null || ctx.state === 'suspended') return;
    const now = ctx.currentTime + delayS;
    const src = ctx.createBufferSource();
    src.buffer = this.getNoiseBuffer(ctx);
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(cutoffStart, now);
    filter.frequency.exponentialRampToValueAtTime(Math.max(60, cutoffEnd), now + durationS);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(Math.max(0.0002, gainPeak), now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationS);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start(now);
    src.stop(now + durationS + 0.03);
  }

  countdownPip(secondsLeft: number, nextIsBurn: boolean, vol: number): void {
    if (vol <= 0 || !this.unlocked) return;
    const base = nextIsBurn ? 660 : 523.25;
    const freq = secondsLeft <= 1 ? base * 1.12 : base;
    this.tone(freq, 0.11, 0.09 * vol, { type: 'triangle' });
  }

  stepTransition(nextKind: LegKind | null, vol: number, full: boolean): void {
    if (vol <= 0 || !this.unlocked) return;
    if (nextKind === 'burn') {
      // Tactical ignition cue: bright fifth up + optional low turbine sweep.
      this.tone(587.33, 0.16, 0.11 * vol, { type: 'triangle' });
      this.tone(880, 0.28, 0.12 * vol, { type: 'sine', delayS: 0.07 });
      if (full) {
        this.tone(95, 0.55, 0.12 * vol, { type: 'sawtooth', freqEnd: 220, attackS: 0.05 });
        this.noiseBurst(0.45, 0.06 * vol, 1400, 320);
      }
      return;
    }
    this.tone(523.25, 0.18, 0.08 * vol, { type: 'sine' });
    this.tone(659.25, 0.22, 0.07 * vol, { type: 'sine', delayS: 0.06 });
  }

  surveyLocked(vol: number): void {
    if (vol <= 0 || !this.unlocked) return;
    // Ascending major-ninth shimmer: C5 -> E5 -> G5 -> D6
    const notes = [523.25, 659.25, 783.99, 1174.66];
    notes.forEach((f, i) => {
      this.tone(f, 0.34, (0.08 - i * 0.01) * vol, { type: 'sine', delayS: i * 0.065 });
    });
  }

  raiderDown(vol: number, full: boolean): void {
    if (vol <= 0 || !this.unlocked) return;
    this.surveyLocked(vol);
    if (full) {
      this.tone(130, 0.85, 0.18 * vol, { type: 'sine', freqEnd: 34, attackS: 0.01 });
      this.noiseBurst(0.75, 0.11 * vol, 1800, 140, 0.02);
    }
  }

  raiderEscaped(vol: number, full: boolean): void {
    if (vol <= 0 || !this.unlocked) return;
    if (full) {
      this.tone(240, 0.45, 0.07 * vol, { type: 'sine', freqEnd: 920, attackS: 0.04 });
    } else {
      this.tone(392, 0.16, 0.06 * vol, { type: 'triangle' });
      this.tone(311.13, 0.24, 0.06 * vol, { type: 'triangle', delayS: 0.09 });
    }
  }

  coopBeacon(vol: number): void {
    if (vol <= 0 || !this.unlocked) return;
    this.tone(587.33, 0.32, 0.075 * vol, { type: 'sine' });
    this.tone(880, 0.42, 0.075 * vol, { type: 'sine', delayS: 0.08 });
  }

  ergGuard(engaged: boolean, vol: number): void {
    if (vol <= 0 || !this.unlocked) return;
    if (engaged) {
      this.tone(330, 0.12, 0.08 * vol, { type: 'triangle' });
      this.tone(277.18, 0.18, 0.08 * vol, { type: 'triangle', delayS: 0.14 });
    } else {
      this.tone(440, 0.14, 0.07 * vol, { type: 'sine' });
    }
  }

  arrival(vol: number, full: boolean): void {
    if (vol <= 0 || !this.unlocked) return;
    // Warm Interstellar-style resolution chord: D4 -> A4 -> D5 -> F#5 -> A5
    const chord = [293.66, 440, 587.33, 739.99, 880];
    chord.forEach((f, i) => {
      this.tone(f, 1.3, 0.065 * vol, { type: 'sine', delayS: i * 0.09, attackS: 0.04 });
    });
    if (full) {
      this.tone(73.42, 1.2, 0.13 * vol, { type: 'sine', freqEnd: 55, attackS: 0.08 });
    }
  }

  hyperspaceLaunch(vol: number): void {
    if (vol <= 0 || !this.unlocked) return;
    this.tone(68, 1.6, 0.11 * vol, { type: 'sine', freqEnd: 165, attackS: 0.25 });
    this.noiseBurst(1.1, 0.045 * vol, 400, 2200, 0.2);
  }
}

const soundEngine = new SoundEngine();

/** Trigger a quick confirmation chime when the rider adjusts volume or audio mode. */
export function previewRideAudio(mode: AudioMode, volume: number): void {
  if (mode === 'muted') return;
  soundEngine.unlock();
  soundEngine.countdownPip(1, mode === 'full', volume);
}

function leadRiderOf(session: SessionSnapshot): SessionSnapshot['riders'][number] | undefined {
  if (session.destination === null) return session.riders[0];
  return session.riders.find((r) => r.riderId === session.destination?.leadRiderId) ?? session.riders[0];
}

/**
 * Hooks the procedural audio synthesizer into the active ride session.
 * Unlocks automatically on the first user click/keypress and emits crisp cues
 * for 3-2-1 leg transitions, survey locks, pursuits, co-op beacons and arrival.
 */
export function useRideAudio(): void {
  const session = useAppStore((s) => s.session);
  const events = useAppStore((s) => s.events);
  const audioMode = useAppStore((s) => s.audioMode);
  const audioVolume = useAppStore((s) => s.audioVolume);

  const lastSessionId = useRef<string | null>(null);
  const lastLegIndex = useRef<number | null>(null);
  const lastCountdownKey = useRef<string>('');
  const lastEventCount = useRef<number>(0);
  const lastEventTs = useRef<number>(0);

  // Unlock Web Audio on first interaction so autoplay policies never block chimes.
  useEffect(() => {
    const unlock = () => soundEngine.unlock();
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);

  // Track session start, 3-2-1 leg countdowns and leg transitions.
  useEffect(() => {
    if (session === null) {
      lastSessionId.current = null;
      lastLegIndex.current = null;
      lastCountdownKey.current = '';
      lastEventCount.current = 0;
      lastEventTs.current = 0;
      return;
    }

    const full = audioMode === 'full';
    const muted = audioMode === 'muted';
    const lead = leadRiderOf(session);

    if (lastSessionId.current !== session.id) {
      lastSessionId.current = session.id;
      lastLegIndex.current = lead?.legIndex ?? null;
      lastCountdownKey.current = '';
      if (!muted && full && (lead?.workoutClockS ?? lead?.elapsedS ?? 99) < 8) {
        soundEngine.hyperspaceLaunch(audioVolume);
      }
      return;
    }

    if (muted || lead === undefined || lead.state !== 'riding') return;
    const legs = lead.legs;
    const idx = lead.legIndex;
    if (legs === null || idx === null) return;
    const current = legs[idx];
    const next = legs[idx + 1];

    if (lastLegIndex.current !== null && idx !== lastLegIndex.current && current !== undefined) {
      soundEngine.stepTransition(current.kind, audioVolume, full);
    }
    lastLegIndex.current = idx;

    if (current !== undefined && lead.workoutClockS !== null) {
      const remaining = Math.ceil(current.endS - lead.workoutClockS);
      if (remaining >= 1 && remaining <= 3) {
        const key = `${idx}:${remaining}`;
        if (key !== lastCountdownKey.current) {
          lastCountdownKey.current = key;
          soundEngine.countdownPip(remaining, next?.kind === 'burn', audioVolume);
        }
      }
    }
  }, [session, audioMode, audioVolume]);

  // Drain newly arrived session events for survey / raider / co-op / arrival chimes.
  useEffect(() => {
    if (events.length === 0) return;
    const muted = audioMode === 'muted';
    const full = audioMode === 'full';
    const leadId = session?.destination?.leadRiderId ?? session?.riders[0]?.riderId ?? null;

    // Filter to events strictly newer than what we already processed.
    const fresh: SessionEvent[] = [];
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.ts < lastEventTs.current) break;
      if (ev.ts === lastEventTs.current && events.length <= lastEventCount.current) break;
      fresh.push(ev);
    }
    lastEventCount.current = events.length;
    lastEventTs.current = events[events.length - 1]!.ts;
    if (muted || fresh.length === 0) return;

    for (const ev of fresh.reverse()) {
      switch (ev.kind) {
        case 'legCompleted':
          if (ev.legKind === 'burn' && ev.riderId === leadId) {
            if (ev.clean) soundEngine.raiderDown(audioVolume, full);
            else soundEngine.raiderEscaped(audioVolume, full);
          } else if (ev.objective && ev.clean) {
            soundEngine.surveyLocked(audioVolume);
          }
          break;
        case 'bothInZone':
          if (ev.streakS === 30 || ev.streakS === 90 || ev.streakS === 180 || ev.streakS % 300 === 0) {
            soundEngine.coopBeacon(audioVolume);
          }
          break;
        case 'rescue':
          soundEngine.coopBeacon(audioVolume);
          break;
        case 'ergGuard':
          soundEngine.ergGuard(ev.engaged, audioVolume);
          break;
        case 'workoutCompleted':
          soundEngine.arrival(audioVolume, full);
          break;
      }
    }
  }, [events, session, audioMode, audioVolume]);
}
