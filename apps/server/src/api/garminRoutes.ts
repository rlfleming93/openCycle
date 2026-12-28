import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { RiderProfileSchema, type GarminLoginStatus } from '@opencycle/shared';

import type { GarminConnector, GarminTokenInfo } from '../garmin/connect.js';
import type { GarminLoginProgress } from '../garmin/login.js';
import { importGarminZip } from '../garmin/zipImport.js';
import type { SessionEngine } from '../session/engine.js';
import type { Db } from '../storage/db.js';
import { ApiError } from './routes.js';
import { AUTO_RECOVER_WINDOW_MS, type UploadQueue } from '../garmin/uploadQueue.js';

const IdParamSchema = z.object({ id: z.string().min(1) });
const RiderIdParamSchema = z.object({ riderId: z.string().min(1) });

export interface GarminRouteDeps {
  db: Db;
  queue: UploadQueue;
  connector: Pick<GarminConnector, 'pullRecentActivities'> &
    Partial<Pick<GarminConnector, 'tokenInfo' | 'disconnect' | 'verifyLogin' | 'clearCooldown'>>;
  engine: SessionEngine;
  hasLogin(riderId: string): boolean;
  runLogin(riderId: string, onProgress: (state: GarminLoginProgress) => void): Promise<void>;
}

/** How many days back the history pull scans on each request. */
const PULL_SINCE_DAYS = 30;

function parseIdParam(params: unknown): string {
  const result = IdParamSchema.safeParse(params);
  if (!result.success) throw new ApiError(400, 'Invalid ride id');
  return result.data.id;
}

function parseRiderIdParam(params: unknown): string {
  const result = RiderIdParamSchema.safeParse(params);
  if (!result.success) throw new ApiError(400, 'Invalid rider id');
  return result.data.riderId;
}

function requireProfile(db: Db, riderId: string): void {
  if (db.prepare('SELECT id FROM profiles WHERE id = ?').get(riderId) === undefined) {
    throw new ApiError(404, `Unknown profile ${riderId}`);
  }
}

function profileAutoUpload(db: Db, riderId: string): boolean {
  const row = db.prepare('SELECT data FROM profiles WHERE id = ?').get(riderId) as { data: string } | undefined;
  if (row === undefined) return false;
  try {
    return RiderProfileSchema.parse(JSON.parse(row.data)).garmin?.autoUpload === true;
  } catch {
    return false;
  }
}

interface StoredLoginStatus {
  state: GarminLoginStatus['state'];
  error?: string;
}

interface PullStatus {
  state: 'idle' | 'running' | 'done' | 'failed';
  imported?: number;
  skipped?: number;
  error?: string;
  updatedAt: number;
}

interface UploadStatusRow {
  uploadStatus: string | null;
  uploadError: string | null;
}

function buildLoginResponse(
  riderId: string,
  hasLogin: (id: string) => boolean,
  tokenInfoFn: ((id: string) => GarminTokenInfo) | undefined,
  queue: Pick<UploadQueue, 'countPendingForRider'>,
  stored: StoredLoginStatus | undefined,
): GarminLoginStatus {
  const info = tokenInfoFn?.(riderId);
  const valid = info ? info.hasLogin : hasLogin(riderId);
  const pendingUploads = typeof queue.countPendingForRider === 'function' ? queue.countPendingForRider(riderId) : undefined;
  return {
    hasLogin: valid,
    state: stored?.state ?? 'idle',
    ...(info !== undefined
      ? {
          health: info.health,
          refreshExpiresAt: info.refreshExpiresAt,
          ...(info.accountId !== undefined ? { accountId: info.accountId } : {}),
          ...(info.accountName !== undefined ? { accountName: info.accountName } : {}),
          rateLimitedUntil: info.rateLimitedUntil,
        }
      : {}),
    ...(pendingUploads !== undefined ? { pendingUploads } : {}),
    ...(stored?.error !== undefined ? { error: stored.error } : {}),
  };
}

/**
 * Garmin login, upload, health check, and history endpoints. Login and history
 * work run in the background after a 202 response. Login status stays in memory
 * while the saved Garmin token pair stays on disk; upload status stays with
 * each ride.
 */
export function registerGarminRoutes(app: FastifyInstance, deps: GarminRouteDeps): void {
  const { db, queue, connector, engine, hasLogin, runLogin } = deps;
  const loginStatuses = new Map<string, StoredLoginStatus>();
  const pullStatuses = new Map<string, PullStatus>();

  app.post('/api/rides/:id/upload', async (req, reply) => {
    const id = parseIdParam(req.params);
    const row = db.prepare('SELECT fit_path AS fitPath FROM rides WHERE id = ?').get(id) as
      | { fitPath: string | null }
      | undefined;
    if (row === undefined) throw new ApiError(404, `Unknown ride ${id}`);
    if (row.fitPath === null) throw new ApiError(409, `Ride ${id} has no FIT file yet`);
    queue.enqueue(id);
    reply.code(202).send({ status: 'queued' });
  });

  app.get('/api/rides/:id/upload-status', async (req) => {
    const id = parseIdParam(req.params);
    const row = db
      .prepare('SELECT upload_status AS uploadStatus, upload_error AS uploadError FROM rides WHERE id = ?')
      .get(id) as UploadStatusRow | undefined;
    if (row === undefined) throw new ApiError(404, `Unknown ride ${id}`);
    return row;
  });

  app.get('/api/garmin/login/:riderId', async (req) => {
    const riderId = parseRiderIdParam(req.params);
    requireProfile(db, riderId);
    return buildLoginResponse(
      riderId,
      hasLogin,
      connector.tokenInfo?.bind(connector),
      queue,
      loginStatuses.get(riderId),
    );
  });

  app.post('/api/garmin/login/:riderId', async (req, reply) => {
    const riderId = parseRiderIdParam(req.params);
    requireProfile(db, riderId);
    const current = loginStatuses.get(riderId)?.state;
    if (current === 'installing' || current === 'running') {
      throw new ApiError(409, `Garmin login already in progress for ${riderId}`);
    }

    let state: GarminLoginProgress = 'running';
    loginStatuses.set(riderId, { state });
    let pending: Promise<void>;
    try {
      pending = runLogin(riderId, (nextState) => {
        state = nextState;
        loginStatuses.set(riderId, { state });
      });
    } catch (err) {
      pending = Promise.reject(err);
    }
    void pending.then(
      () => {
        connector.clearCooldown?.(riderId);
        loginStatuses.set(riderId, { state: 'idle' });
        // Automatically recover missed rides from the last 30 days once the rider connects Garmin.
        if (profileAutoUpload(db, riderId) && typeof queue.enqueuePendingForRider === 'function') {
          const queued = queue.enqueuePendingForRider(riderId, {
            sinceMs: Date.now() - AUTO_RECOVER_WINDOW_MS,
          });
          if (queued > 0) app.log.info({ riderId, queued }, 'garmin login: queued pending rides');
        }
      },
      (err: unknown) => {
        const error = err instanceof Error ? err.message : String(err);
        loginStatuses.set(riderId, { state: 'failed', error });
      },
    );
    reply.code(202).send({ state });
  });

  app.delete('/api/garmin/login/:riderId', async (req, reply) => {
    const riderId = parseRiderIdParam(req.params);
    requireProfile(db, riderId);
    await connector.disconnect?.(riderId);
    loginStatuses.delete(riderId);
    reply.code(204).send();
  });

  app.post('/api/garmin/test/:riderId', async (req) => {
    const riderId = parseRiderIdParam(req.params);
    requireProfile(db, riderId);
    if (connector.verifyLogin === undefined) {
      throw new ApiError(501, 'Garmin connection verification not available');
    }
    try {
      await connector.verifyLogin(riderId);
      loginStatuses.set(riderId, { state: 'idle' });
      return buildLoginResponse(riderId, hasLogin, connector.tokenInfo?.bind(connector), queue, { state: 'idle' });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      throw new ApiError(502, error);
    }
  });

  app.post('/api/garmin/upload-pending/:riderId', async (req, reply) => {
    const riderId = parseRiderIdParam(req.params);
    requireProfile(db, riderId);
    if (!hasLogin(riderId)) {
      throw new ApiError(409, 'Garmin is not connected for this rider; press Connect Garmin on Profiles first');
    }
    const queued = typeof queue.enqueuePendingForRider === 'function' ? queue.enqueuePendingForRider(riderId) : 0;
    reply.code(202).send({ queued });
  });

  app.get('/api/garmin/pull/:riderId/status', async (req) => {
    const riderId = parseRiderIdParam(req.params);
    requireProfile(db, riderId);
    return pullStatuses.get(riderId) ?? { state: 'idle', updatedAt: 0 };
  });

  app.post('/api/garmin/pull/:riderId', async (req, reply) => {
    const riderId = parseRiderIdParam(req.params);
    requireProfile(db, riderId);
    if (engine.session !== null) {
      throw new ApiError(409, 'history pull blocked while a session is active');
    }
    pullStatuses.set(riderId, { state: 'running', updatedAt: Date.now() });
    reply.code(202).send({ status: 'started' });
    void connector
      .pullRecentActivities(riderId, PULL_SINCE_DAYS)
      .then(async (buffers) => {
        let imported = 0;
        let skipped = 0;
        for (const buffer of buffers) {
          try {
            const result = importGarminZip(db, buffer, riderId);
            imported += result.imported;
            skipped += result.skipped;
            for (const error of result.errors) app.log.warn({ error, riderId }, 'garmin pull activity error');
          } catch (err) {
            app.log.error({ err, riderId }, 'garmin pull activity import failed');
          }
          // Yield to the event loop between archives so session ticks, WS
          // broadcasts, and other requests are not starved by a long pull.
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        pullStatuses.set(riderId, { state: 'done', imported, skipped, updatedAt: Date.now() });
        app.log.info({ riderId, imported, skipped }, 'garmin history pull complete');
      })
      .catch((err: unknown) => {
        const error = err instanceof Error ? err.message : String(err);
        pullStatuses.set(riderId, { state: 'failed', error, updatedAt: Date.now() });
        app.log.error({ err, riderId }, 'garmin history pull failed');
      });
  });
}
