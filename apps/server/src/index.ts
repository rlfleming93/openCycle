import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import websocket from '@fastify/websocket';

import { registerActivitiesRoutes } from './api/activitiesRoutes.js';
import { registerDiscoveriesRoutes } from './api/discoveriesRoutes.js';
import { registerGarminRoutes } from './api/garminRoutes.js';
import { registerPlansRoutes } from './api/plansRoutes.js';
import { registerRoutes, WorkoutLibrary } from './api/routes.js';
import { registerTrainingRoutes } from './api/trainingRoutes.js';
import { registerVoyageRoutes } from './api/voyageRoutes.js';
import { registerWs } from './api/ws.js';
import { attachDiscoveries } from './game/discoveries.js';
import { attachVoyage } from './game/voyage.js';
import { boundGarminAccounts, GarminConnector, startGarminKeepalive } from './garmin/connect.js';
import { runGarminLogin } from './garmin/login.js';
import { watchImportFolder } from './garmin/dropFolder.js';
import { attachAutoUpload, UploadQueue } from './garmin/uploadQueue.js';
import { importGarminZip } from './garmin/zipImport.js';
import { DeviceHub } from './devices/hub.js';
import { DeviceRegistry } from './devices/registry.js';
import { SessionEngine } from './session/engine.js';
import { attachKeepAwake } from './session/keepAwake.js';
import { Recorder } from './session/recorder.js';
import { attachRideControls } from './session/rideControls.js';
import { openDb } from './storage/db.js';
import { registerWeb, resolveWebDir } from './web.js';

const app = Fastify({ logger: true });
await app.register(websocket);

// Data + ride files live under OPENCYCLE_DATA_DIR (default ~/.opencycle);
// curated workouts come from the repo's data/plans directory.
const dataDir = process.env.OPENCYCLE_DATA_DIR ?? join(homedir(), '.opencycle');
const plansDir = fileURLToPath(new URL('../../../data/plans/', import.meta.url));

const db = openDb();
const registry = new DeviceRegistry(db);
// Sim devices from OPENCYCLE_SIM (e.g. '2x2'); unset → no sim. Real BLE is
// opt-in via OPENCYCLE_BLE=1 for now; Phase 3's session engine owns scanning.
const sim = process.env.OPENCYCLE_SIM;
const ble = process.env.OPENCYCLE_BLE === '1';
const hub = new DeviceHub({ registry, sim, ble });
app.decorate('deviceHub', hub);

hub.on('bleError', (err) => app.log.warn({ err }, 'bluetooth scan failed to start'));
hub.on('trainer', (trainer) => {
  app.log.info({ id: trainer.id, name: trainer.name }, 'trainer discovered');
  // The session engine never connects drivers; the app owns device
  // lifecycle. Connect on discovery so sim devices emit samples and BLE
  // trainers acquire their GATT link (connect is idempotent).
  void trainer.connect().catch((err: unknown) => {
    app.log.warn({ err, id: trainer.id }, 'trainer connect failed');
  });
});
hub.on('hrm', (hrm) => {
  app.log.info({ id: hrm.id, name: hrm.name }, 'hrm discovered');
  // Reconnect failures only surface as status events; log them with their reason.
  hrm.on('status', (status) => app.log.info({ id: hrm.id, status }, 'hrm status'));
  void hrm.connect().catch((err: unknown) => {
    app.log.warn({ err, id: hrm.id }, 'hrm connect failed');
  });
});

const recorder = new Recorder(db, dataDir);
const engine = new SessionEngine({
  findDriver: (id) => hub.find(id),
  recorder,
  log: (message) => app.log.warn({ message }, 'session engine'),
});
const workoutLibrary = new WorkoutLibrary(db, plansDir, (message) => app.log.warn({ message }, 'workout library'));
const ctx = { db, registry, engine, recorder, hub, workoutLibrary };
registerRoutes(app, ctx);
registerWs(app, ctx);
// A strap picked for a running session may only wake (and be discovered) after Start.
hub.on('hrm', (hrm) => engine.attachHrm(hrm));
attachKeepAwake(engine, (message) => app.log.warn({ message }, 'keep awake'));
// Zwift Ride handlebar buttons steer the session (bias, pause, skip); the
// controller is linked only while a session runs. See docs/ble-protocol.md.
hub.on('controller', (controller) => {
  app.log.info({ id: controller.id, name: controller.name }, 'controller discovered');
  controller.on('status', (status) => app.log.info({ id: controller.id, status }, 'controller status'));
  controller.on('press', (button) => app.log.info({ id: controller.id, button }, 'controller press'));
});
attachRideControls(hub, engine, {
  frameTrainer: process.env.OPENCYCLE_ZWIFT_RIDE_TRAINER || undefined,
  log: (message) => app.log.info({ message }, 'ride controls'),
});

// Phase 5: Garmin import/sync + training/plan routes.
const garmin = new GarminConnector(dataDir, app.log);
const uploadQueue = new UploadQueue(db, garmin, (message) => app.log.info({ message }, 'garmin queue'));
attachAutoUpload(engine, db, uploadQueue);
const listRiderNames = (): Map<string, string> => {
  const rows = db.prepare('SELECT id, data FROM profiles').all() as Array<{ id: string; data: string }>;
  const map = new Map<string, string>();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.data) as { name?: unknown };
      map.set(row.id, typeof parsed.name === 'string' && parsed.name !== '' ? parsed.name : row.id);
    } catch {
      map.set(row.id, row.id);
    }
  }
  return map;
};
const stopGarminKeepalive = startGarminKeepalive(
  () => [...listRiderNames().keys()],
  garmin,
  app.log,
);
registerActivitiesRoutes(app, { db, engine, importZip: (buf, riderId) => importGarminZip(db, buf, riderId) });
registerGarminRoutes(app, {
  db,
  queue: uploadQueue,
  connector: garmin,
  engine,
  hasLogin: (riderId) => garmin.hasLogin(riderId),
  runLogin: (riderId, onProgress) => {
    const names = listRiderNames();
    const otherAccounts = new Map<string, string>();
    for (const [accountId, ownerId] of boundGarminAccounts(dataDir, riderId)) {
      otherAccounts.set(accountId, names.get(ownerId) ?? ownerId);
    }
    return runGarminLogin(dataDir, riderId, onProgress, { conflictAccounts: otherAccounts });
  },
});
registerTrainingRoutes(app, { db });
registerPlansRoutes(app, { db, workoutLibrary });
const stopImportWatcher = watchImportFolder(db, dataDir, (message) => app.log.info({ message }, 'import folder'));

// Phase 6: co-op game discoveries — beacons + rescues materialized from engine
// events; stays subscribed for the process lifetime (sessions change).
attachDiscoveries(engine, db, (message) => app.log.info({ message }, 'discoveries'));
registerDiscoveriesRoutes(app, { db });

// Voyage: every finisher's arrived systems are logged from engine events and
// served per rider.
attachVoyage(engine, db, (message) => app.log.info({ message }, 'voyage'));
registerVoyageRoutes(app, { db });

app.get('/healthz', async () => ({ ok: true }));

// In production (or with OPENCYCLE_WEB_DIR) the server also serves the built
// client, so one process on one port is the whole app: no Vite, no proxy.
const webDir = resolveWebDir();
if (webDir !== undefined) {
  await registerWeb(app, webDir);
  app.log.info({ webDir }, 'serving web client');
} else {
  app.log.info('web client build not found; API only (run `pnpm build` or set OPENCYCLE_WEB_DIR)');
}

app.addHook('onClose', async () => {
  stopGarminKeepalive();
  uploadQueue.stop();
  stopImportWatcher();
  // Stop riders (finalizing their rides), flush any buffered samples, then
  // disconnect devices; the DB closes last so every write lands.
  await engine.stopSession();
  await recorder.flush();
  await hub.stop();
  db.close();
});

// Bind on every interface by default (phones/tablets on the same LAN control
// the session); OPENCYCLE_HOST narrows it to one address.
const host = process.env.OPENCYCLE_HOST ?? '0.0.0.0';
// OPENCYCLE_PORT lets a second (sim) server run beside the app's :4000.
const port = Number(process.env.OPENCYCLE_PORT ?? 4000);

// Real signal handling: close the app so the onClose hook (engine stop +
// recorder flush + hub.stop + db.close) runs on Ctrl-C; exit only after the
// graceful teardown settled.
let shuttingDown = false;
const shutdown = (): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  void app.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

try {
  // Invalid sim specs still fail fast. BLE availability is non-fatal inside
  // the hub, so denied permission cannot prevent the server from listening.
  await hub.start();
  await app.listen({ host, port });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
