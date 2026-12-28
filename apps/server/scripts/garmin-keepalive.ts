import { homedir } from 'node:os';
import { join } from 'node:path';

import { GarminConnector } from '../src/garmin/connect.js';
import { openDb } from '../src/storage/db.js';

/**
 * One-shot Garmin DI token keepalive for every configured rider profile.
 * Safe to invoke from cron / launchd so tokens stay fresh even when
 * openCycle.app stays closed for more than 30 days.
 */
async function main(): Promise<void> {
  const dataDir = process.env.OPENCYCLE_DATA_DIR ?? join(homedir(), '.opencycle');
  const db = openDb(join(dataDir, 'opencycle.db'));
  try {
    const connector = new GarminConnector(dataDir, console);
    const rows = db.prepare('SELECT id, data FROM profiles').all() as Array<{ id: string; data: string }>;
    for (const row of rows) {
      let name = row.id;
      try {
        const parsed = JSON.parse(row.data) as { name?: unknown };
        if (typeof parsed.name === 'string' && parsed.name !== '') name = parsed.name;
      } catch {
        // keep id
      }
      const before = connector.tokenInfo(row.id);
      if (before.health === 'missing') {
        console.log(`[keepalive] ${name}: no Garmin login`);
        continue;
      }
      if (before.health === 'expired') {
        console.log(`[keepalive] ${name}: EXPIRED (reconnect on Profiles)`);
        continue;
      }
      const rotated = await connector.refreshIfLapsing(row.id);
      const after = connector.tokenInfo(row.id);
      const exp = after.refreshExpiresAt !== null ? new Date(after.refreshExpiresAt).toISOString().slice(0, 10) : 'unknown';
      console.log(`[keepalive] ${name}: ${rotated ? 'rotated' : 'fresh'} (valid through ${exp})`);
    }
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
