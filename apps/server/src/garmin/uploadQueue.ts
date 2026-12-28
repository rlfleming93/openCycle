import { RiderProfileSchema, type RiderProfile } from '@opencycle/shared';

import type { SessionEngine } from '../session/engine.js';
import type { Db } from '../storage/db.js';
import { GarminError, type GarminConnector, type GarminTokenInfo } from './connect.js';

/** The connector surface the queue needs; tests inject fakes. */
export type UploadConnector = Pick<GarminConnector, 'uploadFit' | 'hasLogin'> & {
  tokenInfo?: (riderId: string) => GarminTokenInfo;
};

/** upload_status values on the rides row (null = never queued). */
export type UploadStatus = 'pending' | 'uploading' | 'uploaded' | 'failed';

interface RideRow {
  riderId: string;
  fitPath: string | null;
}

interface PendingRideRow {
  id: string;
  summary: string | null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Default exponential backoff delays for transient (network / 5xx) upload errors. */
const DEFAULT_RETRY_DELAYS_MS = [30_000, 120_000, 600_000];
/** Recent window when auto-draining missed rides right after a rider signs in to Garmin. */
const AUTO_RECOVER_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Avoid spamming Garmin with accidental 0-watt / sub-30s aborted sessions during bulk upload-pending. */
function isUploadWorthyRide(summaryJson: string | null): boolean {
  if (summaryJson === null) return true;
  try {
    const s = JSON.parse(summaryJson) as { durationS?: unknown; distanceM?: unknown; avgPowerW?: unknown };
    const durationS = typeof s.durationS === 'number' ? s.durationS : 0;
    const distanceM = typeof s.distanceM === 'number' ? s.distanceM : 0;
    const avgPowerW = typeof s.avgPowerW === 'number' ? s.avgPowerW : 0;
    if (durationS < 30) return false;
    if (avgPowerW <= 0 && distanceM <= 0) return false;
    return true;
  } catch {
    return true;
  }
}

export interface UploadQueueOptions {
  /** Backoff delays for transient errors; empty disables automatic retries. */
  retryDelaysMs?: number[];
}

/**
 * Serial Garmin upload worker. Enqueue marks the ride `pending`; one worker
 * processes rides one at a time through `pending → uploading → uploaded`
 * (or `failed` + `upload_error`). Transient network/5xx errors retry with
 * exponential backoff, and HTTP 429 schedules one retry after Garmin's cooldown.
 * Auth failures (`needs-login`) and missing FIT files fail immediately with an
 * honest, actionable message.
 */
export class UploadQueue {
  private readonly pending = new Set<string>();
  private readonly retryAttempts = new Map<string, number>();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly retryDelaysMs: number[];
  private running = false;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly connector: UploadConnector,
    private readonly log: (message: string) => void = () => {},
    opts: UploadQueueOptions = {},
  ) {
    this.retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    // A previous process may have died mid-upload: rides stuck in
    // pending/uploading never finish on their own, so restarting the server
    // marks them failed with an honest reason (the UI offers a retry).
    this.writeDb(() => {
      this.db
        .prepare(
          "UPDATE rides SET upload_status = 'failed', upload_error = 'interrupted by restart' WHERE upload_status IN ('pending', 'uploading')",
        )
        .run();
    });
  }

  enqueue(rideId: string, opts: { resetRetries?: boolean } = {}): void {
    if (this.stopped) return;
    if (opts.resetRetries !== false) {
      this.retryAttempts.delete(rideId);
      const timer = this.retryTimers.get(rideId);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.retryTimers.delete(rideId);
      }
    }
    this.pending.add(rideId);
    this.writeDb(() => {
      this.db.prepare("UPDATE rides SET upload_status = 'pending', upload_error = NULL WHERE id = ?").run(rideId);
    });
    void this.drain();
  }

  /** Marks a ride failed with a clear reason without hitting Garmin (e.g. missing/expired login on autoUpload). */
  markFailed(rideId: string, reason: string): void {
    this.writeDb(() => {
      this.db
        .prepare("UPDATE rides SET upload_status = 'failed', upload_error = ? WHERE id = ?")
        .run(reason, rideId);
    });
  }

  /**
   * Queues finalized, ride-worthy rides for `riderId` that have not uploaded yet (null or failed).
   * Returns how many rides were queued.
   */
  enqueuePendingForRider(riderId: string, opts: { sinceMs?: number } = {}): number {
    if (!this.hasLogin(riderId)) return 0;
    const rows = (opts.sinceMs === undefined
      ? this.db
          .prepare(
            `SELECT id, summary FROM rides
             WHERE rider_id = ? AND ended_at IS NOT NULL AND fit_path IS NOT NULL
               AND (upload_status IS NULL OR upload_status = 'failed')
             ORDER BY started_at ASC`,
          )
          .all(riderId)
      : this.db
          .prepare(
            `SELECT id, summary FROM rides
             WHERE rider_id = ? AND ended_at IS NOT NULL AND fit_path IS NOT NULL
               AND started_at >= ?
               AND (upload_status IS NULL OR upload_status = 'failed')
             ORDER BY started_at ASC`,
          )
          .all(riderId, opts.sinceMs)) as PendingRideRow[];
    let queued = 0;
    for (const row of rows) {
      if (!isUploadWorthyRide(row.summary)) continue;
      this.enqueue(row.id);
      queued += 1;
    }
    return queued;
  }

  /** Counts finalized, ride-worthy rides for a rider that haven't uploaded yet. */
  countPendingForRider(riderId: string): number {
    try {
      const rows = this.db
        .prepare(
          `SELECT id, summary FROM rides
           WHERE rider_id = ? AND ended_at IS NOT NULL AND fit_path IS NOT NULL
             AND (upload_status IS NULL OR upload_status = 'failed')`,
        )
        .all(riderId) as PendingRideRow[];
      return rows.filter((row) => isUploadWorthyRide(row.summary)).length;
    } catch {
      return 0;
    }
  }

  /** Whether the rider has a saved, non-expired Garmin login. */
  hasLogin(riderId: string): boolean {
    return this.connector.hasLogin(riderId);
  }

  tokenInfo(riderId: string): GarminTokenInfo | null {
    return this.connector.tokenInfo?.(riderId) ?? null;
  }

  /** Cancels any pending retry timers during server shutdown. */
  stop(): void {
    this.stopped = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
  }

  /**
   * Runs a DB write defensively: during shutdown the connection may already
   * be closed (the queue drains in flight while onClose closes the DB), and
   * a throw must surface as a log line, never an unhandled rejection.
   */
  private writeDb(write: () => void): void {
    try {
      write();
    } catch (err) {
      this.log(`garmin upload DB write failed: ${errorMessage(err)}`);
    }
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pending.size > 0 && !this.stopped) {
        const rideId = this.pending.values().next().value;
        if (rideId === undefined) break;
        this.pending.delete(rideId);
        await this.process(rideId);
      }
    } finally {
      this.running = false;
    }
  }

  private scheduleRetry(rideId: string, delayMs: number, reason: string): void {
    if (this.stopped) return;
    const existing = this.retryTimers.get(rideId);
    if (existing !== undefined) clearTimeout(existing);
    this.log(`garmin upload retry scheduled for ride ${rideId} in ${Math.round(delayMs / 1000)}s: ${reason}`);
    const timer = setTimeout(() => {
      this.retryTimers.delete(rideId);
      if (!this.stopped) this.enqueue(rideId, { resetRetries: false });
    }, delayMs);
    timer.unref();
    this.retryTimers.set(rideId, timer);
  }

  private async process(rideId: string): Promise<void> {
    let row: RideRow | undefined;
    try {
      row = this.db
        .prepare('SELECT rider_id AS riderId, fit_path AS fitPath FROM rides WHERE id = ?')
        .get(rideId) as RideRow | undefined;
    } catch (err) {
      this.log(`garmin upload skipped for ride ${rideId}: ${errorMessage(err)}`);
      return;
    }
    if (row === undefined) {
      this.log(`garmin upload skipped: ride ${rideId} no longer exists`);
      return;
    }
    let markedUploading = false;
    this.writeDb(() => {
      this.db
        .prepare("UPDATE rides SET upload_status = 'uploading', upload_error = NULL WHERE id = ?")
        .run(rideId);
      markedUploading = true;
    });
    if (!markedUploading) return;
    try {
      if (row.fitPath === null) {
        throw new GarminError('fatal', `ride ${rideId} has no FIT file (ride not finalized)`);
      }
      await this.connector.uploadFit(row.riderId, row.fitPath);
      this.retryAttempts.delete(rideId);
      this.writeDb(() => {
        this.db.prepare("UPDATE rides SET upload_status = 'uploaded', upload_error = NULL WHERE id = ?").run(rideId);
      });
      this.log(`garmin upload complete for ride ${rideId}`);
    } catch (err) {
      const reason = errorMessage(err);
      const kind = err instanceof GarminError ? err.kind : 'fatal';
      const attempt = this.retryAttempts.get(rideId) ?? 0;

      if (kind === 'rate-limited' && err instanceof GarminError && err.retryAfterMs !== undefined && attempt === 0) {
        this.retryAttempts.set(rideId, 1);
        const mins = Math.ceil(err.retryAfterMs / 60_000);
        this.writeDb(() => {
          this.db
            .prepare("UPDATE rides SET upload_status = 'failed', upload_error = ? WHERE id = ?")
            .run(`${reason} (auto-retry in ${mins} min)`, rideId);
        });
        this.scheduleRetry(rideId, err.retryAfterMs, reason);
        return;
      }

      if (kind === 'transient' && attempt < this.retryDelaysMs.length) {
        const delayMs = this.retryDelaysMs[attempt]!;
        this.retryAttempts.set(rideId, attempt + 1);
        this.writeDb(() => {
          this.db
            .prepare("UPDATE rides SET upload_status = 'failed', upload_error = ? WHERE id = ?")
            .run(`${reason} (retrying automatically…)`, rideId);
        });
        this.scheduleRetry(rideId, delayMs, reason);
        return;
      }

      this.retryAttempts.delete(rideId);
      this.writeDb(() => {
        this.db
          .prepare("UPDATE rides SET upload_status = 'failed', upload_error = ? WHERE id = ?")
          .run(reason, rideId);
      });
      this.log(`garmin upload failed for ride ${rideId}: ${reason}`);
    }
  }
}

function getProfile(db: Db, id: string): RiderProfile | undefined {
  const row = db.prepare('SELECT data FROM profiles WHERE id = ?').get(id) as { data: string } | undefined;
  return row === undefined ? undefined : RiderProfileSchema.parse(JSON.parse(row.data));
}

/**
 * Auto-upload wiring: when a rider leaves a session, enqueue their newest
 * finalized ride if the profile has garmin.autoUpload enabled. If no valid
 * Garmin login exists (missing or expired), record an explicit `failed` state
 * with an actionable message rather than silently dropping the ride.
 */
export function attachAutoUpload(engine: SessionEngine, db: Db, queue: UploadQueue): void {
  engine.on('event', (event) => {
    if (event.kind !== 'riderLeft') return;
    const profile = getProfile(db, event.riderId);
    if (profile?.garmin?.autoUpload !== true) return;
    const ride = db
      .prepare(
        `SELECT id FROM rides WHERE rider_id = ? AND ended_at IS NOT NULL AND fit_path IS NOT NULL
         ORDER BY started_at DESC LIMIT 1`,
      )
      .get(event.riderId) as { id: string } | undefined;
    if (ride === undefined) return;
    if (!queue.hasLogin(event.riderId)) {
      const info = queue.tokenInfo(event.riderId);
      const reason =
        info?.health === 'expired'
          ? 'Garmin login expired — reconnect on Profiles to upload'
          : 'Garmin not connected — connect on Profiles to upload';
      queue.markFailed(ride.id, reason);
      return;
    }
    queue.enqueue(ride.id);
  });
}

export { AUTO_RECOVER_WINDOW_MS };
