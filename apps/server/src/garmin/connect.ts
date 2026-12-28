import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import type { GarminLoginHealth } from '@opencycle/shared';
import { z } from 'zod';

const SSO_EMBED = 'https://sso.garmin.com/sso/embed';
const CONNECTAPI = 'https://connectapi.garmin.com';

/**
 * Garmin churn point — update here.
 *
 * Garmin has no personal API, and Cloudflare answers a scripted or headless sign-in with HTTP 427. This is
 * the Connect Android app's DI OAuth2 flow, as python-garminconnect 0.3.20 drives it and Saga runs in
 * production: the rider signs in once in a real Chrome (login.ts), the SSO service ticket buys an access +
 * refresh token from diauth, and each refresh rotates the pair. Every Garmin string lives here.
 *
 * Upload, from python-garminconnect 0.3.20: `api/activities.py` `upload_activity()` posts multipart field
 * `file` (filename = the file's base name) to `self.garmin_connect_upload`, which `api/base.py` sets to
 * `/upload-service/upload` on connectapi; `client/transport.py` `get_api_headers()` adds the Bearer token,
 * `Accept: application/json` and the native app headers below. Garmin answers 409 for a file it already has.
 */
export const GARMIN = {
  signInUrl: `${SSO_EMBED}?${new URLSearchParams({
    id: 'gauth-widget',
    embedWidget: 'true',
    gauthHost: 'https://sso.garmin.com/sso',
    clientId: 'GarminConnect',
    locale: 'en_US',
    redirectAfterAccountLoginUrl: SSO_EMBED,
    service: SSO_EMBED,
  }).toString()}`,
  /** Origins the sign-in window may navigate to: Garmin's SSO and the Cloudflare challenge frame inside it. */
  signInOrigins: ['https://sso.garmin.com', 'https://challenges.cloudflare.com'],
  tokenUrl: 'https://diauth.garmin.com/di-oauth2-service/oauth/token',
  ticketGrant: 'https://connectapi.garmin.com/di-oauth2-service/oauth/grant/service_ticket',
  // Garmin has renamed the app's client over time; sign-in takes the first one Garmin accepts.
  clientIds: [
    'GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2',
    'GARMIN_CONNECT_MOBILE_ANDROID_DI_2024Q4',
    'GARMIN_CONNECT_MOBILE_ANDROID_DI',
    'GARMIN_CONNECT_MOBILE_IOS_DI',
  ],
  appHeaders: {
    'User-Agent': 'GCM-Android-5.23',
    'X-Garmin-User-Agent':
      'com.garmin.android.apps.connectmobile/5.23; ; Google/sdk_gphone64_arm64/google; Android/33; Dalvik/2.1.0',
    'X-Garmin-Paired-App-Version': '10861',
    'X-Garmin-Client-Platform': 'Android',
    'X-App-Ver': '10861',
    'X-Lang': 'en',
    'X-GCExperience': 'GC5',
    'Accept-Language': 'en-US,en;q=0.9',
  },
  socialProfileUrl: `${CONNECTAPI}/userprofile-service/socialProfile`,
  uploadUrl: `${CONNECTAPI}/upload-service/upload`,
  activityListUrl: (start: number, limit: number, startDate: string): string =>
    `${CONNECTAPI}/activitylist-service/activities/search/activities?${new URLSearchParams({
      start: String(start),
      limit: String(limit),
      startDate,
    }).toString()}`,
  /** Original-file ZIP download, one per activity id. */
  downloadUrl: (activityId: number): string => `${CONNECTAPI}/download-service/files/activity/${activityId}`,
} as const;

/** The SSO service ticket, as it appears in a URL — or a success page's own HTML — on its way back. */
export const GARMIN_TICKET_RE = /[?&]ticket=(ST-[\w-]+)/;

const REQUEST_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const ACTIVITY_PAGE = 100;
const RECONNECT = 'press Connect Garmin on the profile to sign in again';
/** Proactive token refresh window: renew before the 30-day refresh token lapses. */
export const REFRESH_LAPSE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Minimum cooldown after HTTP 429: retrying early resets Garmin's 30-minute lockout. */
export const RATE_LIMIT_MIN_COOLDOWN_MS = 35 * 60 * 1000;

export type GarminErrorKind = 'needs-login' | 'rate-limited' | 'transient' | 'fatal';

/** Structured Garmin failure so callers know whether to retry, cool down on 429, or ask for reconnect. */
export class GarminError extends Error {
  constructor(
    readonly kind: GarminErrorKind,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'GarminError';
  }
}

/** The rider's saved Garmin login: a DI token pair. The path predates the token flow; the name stays. */
export function garminLoginStatePath(dataDir: string, riderId: string): string {
  return join(dataDir, 'garmin', `${riderId}.json`);
}

const tokensSchema = z.object({
  clientId: z.string().min(1),
  accessToken: z.string().min(1),
  accessExpiresAt: z.number(),
  refreshToken: z.string().min(1),
  refreshExpiresAt: z.number().optional(),
  accountId: z.string().min(1).optional(),
  accountName: z.string().min(1).optional(),
});
export type GarminTokens = z.infer<typeof tokensSchema>;

export interface GarminTokenInfo {
  hasLogin: boolean;
  health: GarminLoginHealth;
  refreshExpiresAt: number | null;
  accountId?: string;
  accountName?: string;
  rateLimitedUntil: number | null;
}

export interface GarminSocialProfile {
  accountId: string;
  accountName: string;
}

// Garmin's DI token answer. A refresh may leave out the refresh token when it does not rotate it.
const grantSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  refresh_token: z.string().min(1).optional(),
  refresh_token_expires_in: z.number().positive().optional(),
});

export type GarminFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface LoggerLike {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseRetryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (trimmed === '') return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.ceil(Number(trimmed) * 1000);
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Code Garmin puts on a duplicate in `detailedImportResult.failures`; the file is already there. */
const DUPLICATE_CODE = 202;

/**
 * A 2xx upload answer can still refuse the file (a parse failure in `detailedImportResult.failures`)
 * or be a challenge page; null means Garmin took it (or already had it).
 */
function uploadFailure(text: string): string | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return `not a JSON answer: ${text.slice(0, 120)}`;
  }
  const failures = (body as { detailedImportResult?: { failures?: unknown } } | null)?.detailedImportResult?.failures;
  if (!Array.isArray(failures)) return null;
  for (const failure of failures) {
    const messages = (failure as { messages?: unknown } | null)?.messages;
    for (const message of Array.isArray(messages) ? messages : []) {
      const { code, content } = (message ?? {}) as { code?: unknown; content?: unknown };
      if (code !== DUPLICATE_CODE) return typeof content === 'string' ? content : `failure code ${String(code)}`;
    }
  }
  return null;
}

/** The activity list is a bare array; older answers wrap it in `results`. Anything else is an error, not 0 rides. */
function activityRows(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  const results = (body as { results?: unknown } | null)?.results;
  if (Array.isArray(results)) return results;
  throw new Error('activitylist-service answered in an unknown shape');
}

function dateOnly(d: Date): string {
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

function parseTokens(text: string): GarminTokens | null {
  try {
    const parsed = tokensSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function asId(value: unknown): string | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  return null;
}

/**
 * Reads who Garmin says owns `accessToken` via socialProfile. Returns null if Garmin refuses or omits it
 * (so profile lookups never break an otherwise valid login on a transient hiccup).
 */
export async function fetchSocialProfile(
  accessToken: string,
  fetchFn: GarminFetch = (url, init) => fetch(url, init),
): Promise<GarminSocialProfile | null> {
  try {
    const res = await fetchFn(GARMIN.socialProfileUrl, {
      headers: { ...GARMIN.appHeaders, Accept: 'application/json', Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (body === null || typeof body !== 'object') return null;
    const accountId = asId(body.id) ?? asId(body.profileId);
    if (accountId === null) return null;
    const name = ['fullName', 'displayName', 'userName']
      .map((key) => body[key])
      .find((value): value is string => typeof value === 'string' && value.trim() !== '');
    return { accountId, accountName: name?.trim() ?? accountId };
  } catch {
    return null;
  }
}

/** Scans `<dataDir>/garmin/*.json` and returns Garmin account ids already bound to OTHER riders. */
export function boundGarminAccounts(dataDir: string, excludeRiderId: string): Map<string, string> {
  const map = new Map<string, string>();
  const dir = join(dataDir, 'garmin');
  if (!existsSync(dir)) return map;
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json') || file.startsWith('.')) continue;
      const riderId = file.slice(0, -'.json'.length);
      if (riderId === excludeRiderId) continue;
      const tokens = parseTokens(readFileSync(join(dir, file), 'utf8'));
      if (tokens?.accountId !== undefined) map.set(tokens.accountId, riderId);
    }
  } catch {
    // Non-fatal: directory read issues shouldn't block sign-in.
  }
  return map;
}

/**
 * One POST to the DI token endpoint, made the way the Connect app makes it. A refusal (4xx short of a
 * rate limit) comes back as its status for the caller to judge; limits and outages throw GarminError. No
 * abort signal beyond the timeout: this POST rotates the refresh token, and its answer has to be written down.
 */
export async function grant(
  fetchFn: GarminFetch,
  now: number,
  clientId: string,
  form: Record<string, string>,
  previous?: GarminTokens,
): Promise<GarminTokens | number> {
  let res: Response;
  try {
    res = await fetchFn(GARMIN.tokenUrl, {
      method: 'POST',
      headers: {
        ...GARMIN.appHeaders,
        Authorization: `Basic ${Buffer.from(`${clientId}:`).toString('base64')}`,
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cache-Control': 'no-cache',
      },
      body: new URLSearchParams({ ...form, client_id: clientId }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new GarminError('transient', `Garmin token service unreachable: ${errorMessage(err)}`);
  }
  if (res.status === 429) {
    const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'), now);
    await res.body?.cancel();
    throw new GarminError(
      'rate-limited',
      'Garmin rate-limited this request (HTTP 429); backing off 35 minutes',
      Math.max(RATE_LIMIT_MIN_COOLDOWN_MS, retryAfter ?? 0),
    );
  }
  if (res.status >= 400 && res.status < 500 && res.status !== 408) {
    await res.body?.cancel();
    return res.status;
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new GarminError('transient', `Garmin token service returned HTTP ${res.status}; try again later`);
  }
  const minted = grantSchema.safeParse(await res.json().catch(() => null));
  if (!minted.success) throw new GarminError('transient', 'Garmin token service returned no access token');
  const { access_token: accessToken, expires_in: expiresIn, refresh_token: rotated, refresh_token_expires_in: refreshIn } =
    minted.data;
  // Without a new refresh token, the saved one stays good.
  const refreshing =
    rotated !== undefined
      ? { refreshToken: rotated, refreshExpiresAt: refreshIn === undefined ? undefined : now + refreshIn * 1000 }
      : previous && { refreshToken: previous.refreshToken, refreshExpiresAt: previous.refreshExpiresAt };
  if (!refreshing) throw new GarminError('transient', 'Garmin token service returned no refresh token');
  return {
    clientId: issuedTo(accessToken) ?? clientId,
    accessToken,
    accessExpiresAt: now + expiresIn * 1000,
    ...refreshing,
    ...(previous?.accountId !== undefined ? { accountId: previous.accountId } : {}),
    ...(previous?.accountName !== undefined ? { accountName: previous.accountName } : {}),
  };
}

// The access token (a JWT) names the client it was issued to; refreshes must present that client.
function issuedTo(accessToken: string): string | null {
  try {
    const claims = z
      .object({ client_id: z.string().min(1) })
      .safeParse(JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString('utf8')));
    return claims.success ? claims.data.client_id : null;
  } catch {
    return null;
  }
}

export interface ExchangeTicketOptions {
  /** Map of Garmin accountId -> human rider name already connected on another profile. */
  conflictAccounts?: Map<string, string>;
}

/**
 * Trades a sign-in's service ticket for a token pair, verifies the Garmin account via socialProfile
 * (rejecting cross-rider account mixups when `conflictAccounts` is supplied), and saves it atomically.
 */
export async function exchangeTicket(
  tokensPath: string,
  ticket: string,
  fetchFn: GarminFetch = (url, init) => fetch(url, init),
  opts: ExchangeTicketOptions = {},
): Promise<GarminTokens> {
  let tokens: GarminTokens | number = 0;
  for (const clientId of GARMIN.clientIds) {
    tokens = await grant(fetchFn, Date.now(), clientId, {
      grant_type: GARMIN.ticketGrant,
      service_ticket: ticket,
      service_url: SSO_EMBED,
    });
    if (typeof tokens !== 'number') break;
  }
  if (typeof tokens === 'number') {
    throw new GarminError('needs-login', `Garmin would not trade the sign-in for tokens (HTTP ${tokens}); sign in again`);
  }
  const social = await fetchSocialProfile(tokens.accessToken, fetchFn);
  if (social !== null) {
    const existingOwner = opts.conflictAccounts?.get(social.accountId);
    if (existingOwner !== undefined) {
      throw new GarminError(
        'fatal',
        `That Garmin account (${social.accountName}) is already connected to ${existingOwner}. Sign in with this rider's own Garmin account.`,
      );
    }
    tokens = { ...tokens, accountId: social.accountId, accountName: social.accountName };
  }
  await writeTokens(tokensPath, tokens);
  return tokens;
}

// The token file is the whole credential: written under a temporary name so a crash cannot leave half a
// file, 0600 inside a 0700 directory, and flushed before the rename so a power cut cannot empty it.
async function writeTokens(path: string, tokens: GarminTokens): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const tmp = join(dir, `.tokens.${randomBytes(8).toString('hex')}.tmp`);
  try {
    const handle = await open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(JSON.stringify(tokens), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/**
 * Garmin Connect through the rider's saved DI token pair: FIT uploads, history pull, proactive keepalive,
 * and honest token health. The access token is renewed when expired or on 401; 429 enforces a 35-minute
 * cooldown per rider so we never reset Garmin's lockout clock.
 */
export class GarminConnector {
  /** Refreshes run one at a time: two at once would spend the same refresh token and sign the rider out. */
  #refreshing: Promise<unknown> = Promise.resolve();
  /** Per-rider 429 cooldown deadline (ms epoch); no Garmin calls run until it passes. */
  private readonly cooldownUntil = new Map<string, number>();

  constructor(
    private readonly dataDir: string,
    private readonly log: LoggerLike,
    private readonly fetchFn: GarminFetch = (url, init) => fetch(url, init),
    private readonly now: () => number = Date.now,
  ) {}

  loginStatePath(riderId: string): string {
    return garminLoginStatePath(this.dataDir, riderId);
  }

  /** Disk-only token health check: expired refresh tokens honestly report `expired` and `hasLogin: false`. */
  tokenInfo(riderId: string): GarminTokenInfo {
    const now = this.now();
    const cooldown = this.cooldownUntil.get(riderId) ?? null;
    const rateLimitedUntil = cooldown !== null && cooldown > now ? cooldown : null;
    let tokens: GarminTokens | null = null;
    try {
      tokens = parseTokens(readFileSync(this.loginStatePath(riderId), 'utf8'));
    } catch {
      tokens = null;
    }
    if (tokens === null) {
      return { hasLogin: false, health: 'missing', refreshExpiresAt: null, rateLimitedUntil };
    }
    const refreshExpiresAt = tokens.refreshExpiresAt ?? null;
    let health: GarminLoginHealth = 'connected';
    if (refreshExpiresAt !== null) {
      if (refreshExpiresAt <= now) health = 'expired';
      else if (refreshExpiresAt - now <= REFRESH_LAPSE_WINDOW_MS) health = 'expiring';
    }
    return {
      hasLogin: health === 'connected' || health === 'expiring',
      health,
      refreshExpiresAt,
      ...(tokens.accountId !== undefined ? { accountId: tokens.accountId } : {}),
      ...(tokens.accountName !== undefined ? { accountName: tokens.accountName } : {}),
      rateLimitedUntil,
    };
  }

  hasLogin(riderId: string): boolean {
    return this.tokenInfo(riderId).hasLogin;
  }

  /** Removes a rider's saved Garmin token pair and clears any cooldown. */
  async disconnect(riderId: string): Promise<void> {
    this.cooldownUntil.delete(riderId);
    await unlink(this.loginStatePath(riderId)).catch(() => undefined);
  }

  /** Clears a rider's rate-limit cooldown after a fresh interactive login. */
  clearCooldown(riderId: string): void {
    this.cooldownUntil.delete(riderId);
  }

  /**
   * Proactively rotates the DI token pair when the refresh token is within `withinMs` of lapsing (default
   * 7 days) so 30-day inactivity gaps never silently sign the rider out. Returns true if a refresh ran.
   */
  async refreshIfLapsing(riderId: string, withinMs = REFRESH_LAPSE_WINDOW_MS): Promise<boolean> {
    const info = this.tokenInfo(riderId);
    if (info.health === 'missing' || info.health === 'expired') return false;
    if (info.rateLimitedUntil !== null) return false;
    const tokens = await this.readTokens(riderId);
    const needsRotate =
      tokens.refreshExpiresAt === undefined || tokens.refreshExpiresAt - this.now() <= withinMs;
    if (!needsRotate) {
      // Backfill accountName/accountId once for legacy token files without rotating the refresh token.
      if (tokens.accountId === undefined && tokens.accessExpiresAt > this.now()) {
        const social = await fetchSocialProfile(tokens.accessToken, this.fetchFn);
        if (social !== null) {
          await writeTokens(this.loginStatePath(riderId), {
            ...tokens,
            accountId: social.accountId,
            accountName: social.accountName,
          });
        }
      }
      return false;
    }
    const renewed = await this.refresh(riderId, tokens);
    if (renewed.accountId === undefined) {
      const social = await fetchSocialProfile(renewed.accessToken, this.fetchFn);
      if (social !== null) {
        await writeTokens(this.loginStatePath(riderId), {
          ...renewed,
          accountId: social.accountId,
          accountName: social.accountName,
        });
      }
    }
    this.log.info(`garmin keepalive: rotated token pair for rider ${riderId}`);
    return true;
  }

  /** Actively verifies the rider's saved token against Garmin socialProfile (refreshing if needed). */
  async verifyLogin(riderId: string): Promise<GarminTokenInfo> {
    const res = await this.call(riderId, GARMIN.socialProfileUrl, 'application/json', REQUEST_TIMEOUT_MS);
    if (!res.ok) {
      const status = res.status;
      await res.body?.cancel();
      if (status === 401 || status === 403) {
        throw new GarminError('needs-login', `Garmin refused the saved login (HTTP ${status}); ${RECONNECT}`);
      }
      throw new GarminError('transient', `Garmin profile check returned HTTP ${status}`);
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (body !== null && typeof body === 'object') {
      const accountId = asId(body.id) ?? asId(body.profileId);
      const accountName = ['fullName', 'displayName', 'userName']
        .map((key) => body[key])
        .find((value): value is string => typeof value === 'string' && value.trim() !== '');
      if (accountId !== null) {
        const current = await this.readTokens(riderId);
        if (current.accountId !== accountId || current.accountName !== (accountName?.trim() ?? accountId)) {
          await writeTokens(this.loginStatePath(riderId), {
            ...current,
            accountId,
            accountName: accountName?.trim() ?? accountId,
          });
        }
      }
    }
    return this.tokenInfo(riderId);
  }

  /** Uploads a finalized FIT file. Garmin answers 409 for a file it already has; that counts as uploaded. */
  async uploadFit(riderId: string, fitPath: string): Promise<void> {
    if (!existsSync(fitPath)) {
      throw new GarminError('fatal', `FIT file not found: ${fitPath}`);
    }
    const data = await readFile(fitPath);
    const name = basename(fitPath);
    try {
      const res = await this.call(riderId, GARMIN.uploadUrl, 'application/json', REQUEST_TIMEOUT_MS, () => {
        const form = new FormData();
        form.append('file', new Blob([data]), name);
        return { method: 'POST', body: form };
      });
      if (res.status === 409) {
        await res.body?.cancel();
        this.log.info(`garmin upload: already on Garmin: ${fitPath}`);
        return;
      }
      if (!res.ok) {
        const text = (await res.text()).slice(0, 300);
        const kind: GarminErrorKind = res.status === 408 || res.status >= 500 ? 'transient' : 'fatal';
        throw new GarminError(kind, `upload-service returned HTTP ${res.status}: ${text}`);
      }
      const failure = uploadFailure(await res.text());
      if (failure !== null) {
        throw new GarminError('fatal', `upload-service answered HTTP ${res.status} but did not take the file: ${failure}`);
      }
      this.log.info(`garmin upload ok: ${fitPath}`);
    } catch (err) {
      if (err instanceof GarminError) {
        throw new GarminError(err.kind, `Garmin FIT upload failed for ${fitPath}: ${err.message}`, err.retryAfterMs);
      }
      throw new GarminError('transient', `Garmin FIT upload failed for ${fitPath}: ${errorMessage(err)}`);
    }
  }

  /** Original FIT/ZIP buffers for the rider's activities started within `sinceDays`. */
  async pullRecentActivities(riderId: string, sinceDays: number): Promise<Buffer[]> {
    const startDate = dateOnly(new Date(this.now() - sinceDays * 24 * 60 * 60 * 1000));
    const activityIds: number[] = [];
    for (let start = 0; ; start += ACTIVITY_PAGE) {
      const res = await this.call(riderId, GARMIN.activityListUrl(start, ACTIVITY_PAGE, startDate), 'application/json', REQUEST_TIMEOUT_MS);
      if (!res.ok) {
        await res.body?.cancel();
        throw new GarminError(res.status >= 500 ? 'transient' : 'fatal', `activitylist-service returned HTTP ${res.status}`);
      }
      const body = (await res.json()) as unknown;
      const rows = activityRows(body);
      for (const row of rows) {
        const id = (row as { activityId?: unknown } | null)?.activityId;
        if (typeof id === 'number') activityIds.push(id);
      }
      if (rows.length < ACTIVITY_PAGE) break;
    }
    this.log.info(`garmin history pull: ${activityIds.length} activities since ${sinceDays} days`);
    const buffers: Buffer[] = [];
    for (const activityId of activityIds) {
      const res = await this.call(riderId, GARMIN.downloadUrl(activityId), '*/*', DOWNLOAD_TIMEOUT_MS);
      if (!res.ok) {
        await res.body?.cancel();
        throw new GarminError(
          res.status >= 500 ? 'transient' : 'fatal',
          `failed to download Garmin activity ${activityId}: download-service returned HTTP ${res.status}`,
        );
      }
      buffers.push(Buffer.from(await res.arrayBuffer()));
    }
    return buffers;
  }

  /** One bearer request on connectapi; renews the access token first when expired, and once on a 401. */
  private async call(
    riderId: string,
    url: string,
    accept: string,
    timeoutMs: number,
    init: () => RequestInit = () => ({}),
  ): Promise<Response> {
    const cooldown = this.cooldownUntil.get(riderId);
    if (cooldown !== undefined && cooldown > this.now()) {
      const waitMin = Math.ceil((cooldown - this.now()) / 60_000);
      throw new GarminError(
        'rate-limited',
        `Garmin rate-limit cooldown active (${waitMin} min remaining)`,
        cooldown - this.now(),
      );
    }
    let tokens = await this.readTokens(riderId);
    if (tokens.refreshExpiresAt !== undefined && tokens.refreshExpiresAt <= this.now()) {
      throw new GarminError('needs-login', `Saved Garmin login expired; ${RECONNECT}`);
    }
    if (tokens.accessExpiresAt <= this.now()) tokens = await this.refresh(riderId, tokens);
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(url, {
          ...init(),
          headers: { ...GARMIN.appHeaders, Accept: accept, Authorization: `Bearer ${tokens.accessToken}` },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw new GarminError('transient', `Garmin request failed: ${errorMessage(err)}`);
      }
      if (res.status === 429) {
        const retryAfter = Math.max(
          RATE_LIMIT_MIN_COOLDOWN_MS,
          parseRetryAfterMs(res.headers.get('retry-after'), this.now()) ?? 0,
        );
        this.cooldownUntil.set(riderId, this.now() + retryAfter);
        await res.body?.cancel();
        throw new GarminError(
          'rate-limited',
          `Garmin rate-limited this request (HTTP 429); cooling down ${Math.ceil(retryAfter / 60_000)} min`,
          retryAfter,
        );
      }
      if (res.status !== 401) return res;
      await res.body?.cancel();
      if (attempt > 0) throw new GarminError('needs-login', `Garmin refused the saved login (HTTP 401); ${RECONNECT}`);
      tokens = await this.refresh(riderId, tokens);
    }
  }

  private refresh(riderId: string, stale: GarminTokens): Promise<GarminTokens> {
    const next = this.#refreshing.catch(() => undefined).then(() => this.refreshNow(riderId, stale));
    this.#refreshing = next;
    return next;
  }

  private async refreshNow(riderId: string, stale: GarminTokens): Promise<GarminTokens> {
    const current = await this.readTokens(riderId);
    // Another call or a new sign-in already renewed the pair: use it rather than spend a retired token.
    if (current.accessToken !== stale.accessToken && current.accessExpiresAt > this.now()) return current;
    let renewed: GarminTokens | number;
    try {
      renewed = await grant(
        this.fetchFn,
        this.now(),
        current.clientId,
        { grant_type: 'refresh_token', refresh_token: current.refreshToken },
        current,
      );
    } catch (err) {
      if (err instanceof GarminError && err.kind === 'rate-limited' && err.retryAfterMs !== undefined) {
        this.cooldownUntil.set(riderId, this.now() + err.retryAfterMs);
      }
      throw err;
    }
    if (typeof renewed === 'number') {
      throw new GarminError('needs-login', `Garmin turned down the saved login (HTTP ${renewed}); ${RECONNECT}`);
    }
    // A sign-in that landed during the grant is the newer login: keep it, drop the pair just minted.
    const onDisk = await this.readTokens(riderId);
    if (onDisk.refreshToken !== current.refreshToken) return onDisk;
    // Garmin has already retired the old refresh token, so the new pair is on disk before anything uses it.
    await writeTokens(this.loginStatePath(riderId), renewed);
    return renewed;
  }

  private async readTokens(riderId: string): Promise<GarminTokens> {
    let text: string;
    try {
      text = await readFile(this.loginStatePath(riderId), 'utf8');
    } catch {
      throw new GarminError('needs-login', `No Garmin login for rider ${riderId}; press Connect Garmin on the profile`);
    }
    const tokens = parseTokens(text);
    if (tokens === null) throw new GarminError('needs-login', `The saved Garmin login for rider ${riderId} is unreadable; ${RECONNECT}`);
    return tokens;
  }
}

/**
 * Proactive token keepalive loop: checks every rider profile on startup (after a short settle delay) and
 * every 6 hours, rotating any Garmin DI refresh token within 7 days of expiry so long breaks between
 * indoor rides never silently break auto-upload.
 */
export function startGarminKeepalive(
  listRiderIds: () => string[],
  connector: Pick<GarminConnector, 'refreshIfLapsing'>,
  log: LoggerLike,
  opts: { initialDelayMs?: number; intervalMs?: number } = {},
): () => void {
  const initialDelayMs = opts.initialDelayMs ?? 30_000;
  const intervalMs = opts.intervalMs ?? 6 * 60 * 60 * 1000;
  let stopped = false;

  const sweep = async () => {
    if (stopped) return;
    let ids: string[];
    try {
      ids = listRiderIds();
    } catch {
      return;
    }
    for (const riderId of ids) {
      if (stopped) return;
      try {
        await connector.refreshIfLapsing(riderId);
      } catch (err) {
        log.warn(`garmin keepalive failed for rider ${riderId}: ${errorMessage(err)}`);
      }
    }
  };

  const initialTimer = setTimeout(() => void sweep(), initialDelayMs);
  initialTimer.unref();
  const interval = setInterval(() => void sweep(), intervalMs);
  interval.unref();

  return () => {
    stopped = true;
    clearTimeout(initialTimer);
    clearInterval(interval);
  };
}
