import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  exchangeTicket,
  GARMIN,
  GarminConnector,
  GarminError,
  garminLoginStatePath,
  REFRESH_LAPSE_WINDOW_MS,
  type GarminFetch,
  type GarminTokens,
} from './connect.js';

const NOW = 1_800_000_000_000;
const DAY_MS = 86_400_000;
const silent = { info: () => {}, warn: () => {}, error: () => {} };

describe('GarminConnector token rotation, expiry, and keepalive', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // Garmin retires R1 the moment it issues R2: an upload that ran on A2 before R2 hit disk could lose it.
  it.each([
    ['expired access token', NOW - 1, ['token', 'upload']],
    ['401 from the upload', NOW + 3_600_000, ['upload', 'token', 'upload']],
  ])('%s: saves the rotated pair before the request that uses it', async (_name, accessExpiresAt, expectedCalls) => {
    dir = mkdtempSync(join(tmpdir(), 'opencycle-garmin-'));
    mkdirSync(join(dir, 'garmin'));
    const tokensPath = garminLoginStatePath(dir, 'r1');
    const old: GarminTokens = {
      clientId: 'C',
      accessToken: 'A1',
      accessExpiresAt,
      refreshToken: 'R1',
      refreshExpiresAt: NOW + 20 * DAY_MS,
    };
    writeFileSync(tokensPath, JSON.stringify(old));
    const fitPath = join(dir, 'ride.fit');
    writeFileSync(fitPath, Buffer.from('fit bytes'));

    const calls: string[] = [];
    const fakeFetch: GarminFetch = async (url, init) => {
      const headers = init.headers as Record<string, string>;
      if (url === GARMIN.tokenUrl) {
        calls.push('token');
        expect(String(init.body)).toContain('refresh_token=R1');
        return Response.json({ access_token: 'A2', expires_in: 3600, refresh_token: 'R2', refresh_token_expires_in: 7_776_000 });
      }
      calls.push('upload');
      if (headers.Authorization === 'Bearer A1') return new Response(null, { status: 401 });
      expect(headers.Authorization).toBe('Bearer A2');
      expect(JSON.parse(readFileSync(tokensPath, 'utf8'))).toMatchObject({ accessToken: 'A2', refreshToken: 'R2' });
      return new Response('{}', { status: 201 });
    };

    await new GarminConnector(dir, silent, fakeFetch, () => NOW).uploadFit('r1', fitPath);

    expect(calls).toEqual(expectedCalls);
    expect(statSync(tokensPath).mode & 0o777).toBe(0o600);
  });

  it('honestly reports expired refresh tokens as not logged in', () => {
    dir = mkdtempSync(join(tmpdir(), 'opencycle-garmin-'));
    mkdirSync(join(dir, 'garmin'));
    writeFileSync(
      garminLoginStatePath(dir, 'expired-rider'),
      JSON.stringify({
        clientId: 'C',
        accessToken: 'A1',
        accessExpiresAt: NOW - 10_000,
        refreshToken: 'R1',
        refreshExpiresAt: NOW - 1000,
        accountName: 'Ryan',
      }),
    );
    writeFileSync(
      garminLoginStatePath(dir, 'expiring-rider'),
      JSON.stringify({
        clientId: 'C',
        accessToken: 'A1',
        accessExpiresAt: NOW + 10_000,
        refreshToken: 'R1',
        refreshExpiresAt: NOW + 3 * DAY_MS,
      }),
    );

    const connector = new GarminConnector(dir, silent, async () => new Response(), () => NOW);
    expect(connector.hasLogin('missing')).toBe(false);
    expect(connector.tokenInfo('missing').health).toBe('missing');

    expect(connector.hasLogin('expired-rider')).toBe(false);
    expect(connector.tokenInfo('expired-rider')).toMatchObject({
      hasLogin: false,
      health: 'expired',
      accountName: 'Ryan',
    });

    expect(connector.hasLogin('expiring-rider')).toBe(true);
    expect(connector.tokenInfo('expiring-rider').health).toBe('expiring');
  });

  it('refreshIfLapsing rotates tokens within 7 days of expiry and skips healthy ones', async () => {
    dir = mkdtempSync(join(tmpdir(), 'opencycle-garmin-'));
    mkdirSync(join(dir, 'garmin'));
    const lapsingPath = garminLoginStatePath(dir, 'lapsing');
    writeFileSync(
      lapsingPath,
      JSON.stringify({
        clientId: 'C',
        accessToken: 'A1',
        accessExpiresAt: NOW + 3_600_000,
        refreshToken: 'R1',
        refreshExpiresAt: NOW + REFRESH_LAPSE_WINDOW_MS - 1000,
        accountId: '123',
        accountName: 'Mikala',
      }),
    );
    writeFileSync(
      garminLoginStatePath(dir, 'fresh'),
      JSON.stringify({
        clientId: 'C',
        accessToken: 'AF',
        accessExpiresAt: NOW + 3_600_000,
        refreshToken: 'RF',
        refreshExpiresAt: NOW + 25 * DAY_MS,
        accountId: '456',
        accountName: 'Ryan',
      }),
    );

    const calls: string[] = [];
    const fakeFetch: GarminFetch = async (url) => {
      calls.push(url);
      return Response.json({
        access_token: 'A2',
        expires_in: 3600,
        refresh_token: 'R2',
        refresh_token_expires_in: 30 * 86_400,
      });
    };

    const connector = new GarminConnector(dir, silent, fakeFetch, () => NOW);
    expect(await connector.refreshIfLapsing('fresh')).toBe(false);
    expect(calls).toEqual([]);

    expect(await connector.refreshIfLapsing('lapsing')).toBe(true);
    expect(calls).toEqual([GARMIN.tokenUrl]);
    expect(JSON.parse(readFileSync(lapsingPath, 'utf8'))).toMatchObject({
      accessToken: 'A2',
      refreshToken: 'R2',
      accountId: '123',
      accountName: 'Mikala',
    });
  });

  it('enforces a 429 cooldown so retries do not extend Garmin rate limits', async () => {
    dir = mkdtempSync(join(tmpdir(), 'opencycle-garmin-'));
    mkdirSync(join(dir, 'garmin'));
    writeFileSync(
      garminLoginStatePath(dir, 'r1'),
      JSON.stringify({
        clientId: 'C',
        accessToken: 'A1',
        accessExpiresAt: NOW + 3_600_000,
        refreshToken: 'R1',
        refreshExpiresAt: NOW + 20 * DAY_MS,
      }),
    );
    const fitPath = join(dir, 'ride.fit');
    writeFileSync(fitPath, Buffer.from('fit'));

    let fetchCount = 0;
    const connector = new GarminConnector(
      dir,
      silent,
      async () => {
        fetchCount += 1;
        return new Response(null, { status: 429 });
      },
      () => NOW,
    );

    await expect(connector.uploadFit('r1', fitPath)).rejects.toMatchObject({ kind: 'rate-limited' });
    expect(fetchCount).toBe(1);
    expect(connector.tokenInfo('r1').rateLimitedUntil).toBeGreaterThan(NOW);

    // Second call during cooldown refuses immediately without touching the network.
    await expect(connector.uploadFit('r1', fitPath)).rejects.toBeInstanceOf(GarminError);
    expect(fetchCount).toBe(1);
  });

  it('rejects cross-account sign-in when that Garmin account belongs to another rider', async () => {
    dir = mkdtempSync(join(tmpdir(), 'opencycle-garmin-'));
    mkdirSync(join(dir, 'garmin'));
    const tokensPath = garminLoginStatePath(dir, 'mikala');
    const fakeFetch: GarminFetch = async (url) => {
      if (url === GARMIN.tokenUrl) {
        return Response.json({
          access_token: 'A1',
          expires_in: 3600,
          refresh_token: 'R1',
          refresh_token_expires_in: 30 * 86_400,
        });
      }
      return Response.json({ id: 999, fullName: 'Ryan Fleming' });
    };

    await expect(
      exchangeTicket(tokensPath, 'ST-abc', fakeFetch, {
        conflictAccounts: new Map([['999', 'Ryan']]),
      }),
    ).rejects.toThrow(/already connected to Ryan/);
  });
});
