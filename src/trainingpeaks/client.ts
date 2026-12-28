// Read-only TrainingPeaks client. Written from scratch against TrainingPeaks'
// web API; nagelflorian/trainingpeaks-mcp-server was used only as a reference
// for which endpoints exist (it ships without a LICENSE file, so none of its
// code is copied).
//
// Runtime-agnostic: uses global fetch only, so it runs in Node >=18 and in
// Cloudflare Workers. The TP_AUTH_COOKIE value is never logged or echoed.

const BASE_URL = 'https://tpapi.trainingpeaks.com';
const TOKEN_SAFETY_MARGIN_MS = 60_000;

/** TrainingPeaks answered 402: the feature is not part of the account's plan (e.g. the PMC needs Premium). */
export class TrainingPeaksPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrainingPeaksPlanError';
  }
}

export class TrainingPeaksAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrainingPeaksAuthError';
  }
}

const EXPIRED_MESSAGE =
  'TrainingPeaks session expired or TP_AUTH_COOKIE is invalid. Either set TP_USERNAME and TP_PASSWORD for automatic login, ' +
  'or copy a fresh "Production_tpAuth" cookie from app.trainingpeaks.com (DevTools > Application > Cookies) into TP_AUTH_COOKIE.';

const MISSING_MESSAGE =
  'TrainingPeaks is not configured. Set the secrets TP_USERNAME and TP_PASSWORD (automatic login) or TP_AUTH_COOKIE ' +
  '(the "Production_tpAuth" cookie from a logged-in app.trainingpeaks.com session).';

interface Session {
  token: string;
  athleteId: number;
  expiresAt: number;
}

/**
 * How to authenticate. Provide a static cookie, username+password, or both.
 * With credentials the client logs in by itself whenever the cookie is missing
 * or expired; `store` (optional) persists the fresh cookie across isolates so we
 * don't log in on every cold start.
 */
export interface TpAuth {
  cookie?: string;
  username?: string;
  password?: string;
  store?: { get(): Promise<string | undefined>; set(value: string): Promise<void> };
}

const LOGIN_URL = 'https://home.trainingpeaks.com/login';
const LOGIN_COOLDOWN_MS = 5 * 60_000;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

let cache: { cookie: string; session: Session } | undefined;
let loginInFlight: Promise<string> | undefined;
// After a failed login, don't hammer TrainingPeaks (risk of locking the account / bot flags).
let lastLoginFailure: { at: number; message: string } | undefined;

function normalizeCookie(raw: string): string {
  // Accept either the bare value or a pasted "Production_tpAuth=value" / full cookie header.
  const trimmed = raw.trim();
  const match = trimmed.match(/Production_tpAuth=([^;\s]+)/);
  return match ? match[1] : trimmed.replace(/^["']|["']$/g, '');
}

function setCookies(res: Response): string[] {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  return h.getSetCookie ? h.getSetCookie() : (res.headers.get('set-cookie') ?? '').split(/,(?=\s*[^;,]+=)/);
}

function cookieValue(res: Response, name: string): string | undefined {
  for (const c of setCookies(res)) {
    const m = c.trim().match(new RegExp(`^${name}=([^;]*)`));
    if (m && m[1]) return m[1];
  }
  return undefined;
}

// Logs in through the website's form (anti-forgery token + username/password) and returns the
// Production_tpAuth cookie. Accounts with MFA, or a captcha that rejects server-side requests,
// cannot log in this way and get a clear error pointing at TP_AUTH_COOKIE instead.
async function login(username: string, password: string): Promise<string> {
  if (lastLoginFailure && Date.now() - lastLoginFailure.at < LOGIN_COOLDOWN_MS) {
    throw new TrainingPeaksAuthError(`${lastLoginFailure.message} (not retrying for a few minutes to avoid locking the account).`);
  }
  const fail = (message: string): never => {
    lastLoginFailure = { at: Date.now(), message };
    throw new TrainingPeaksAuthError(message);
  };

  const page = await safeFetch(LOGIN_URL, { headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' } });
  const html = await page.text();
  const csrfCookie = cookieValue(page, '__RequestVerificationToken');
  const field = html.match(/name="__RequestVerificationToken"[^>]*value="([^"]+)"/)?.[1];
  if (!page.ok || !csrfCookie || !field) fail('TrainingPeaks login page did not look as expected; automatic login is unavailable. Use TP_AUTH_COOKIE instead.');

  const body = new URLSearchParams({
    __RequestVerificationToken: field!,
    Username: username,
    Password: password,
    CaptchaToken: '',
    CaptchaHidden: 'true',
    Attempts: '',
    SelectedMfaMethod: '',
  });
  const res = await safeFetch(LOGIN_URL, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'User-Agent': BROWSER_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: `__RequestVerificationToken=${csrfCookie}`,
      Referer: LOGIN_URL,
      Origin: 'https://home.trainingpeaks.com',
    },
    body: body.toString(),
  });

  const authCookie = cookieValue(res, 'Production_tpAuth');
  if (authCookie) {
    lastLoginFailure = undefined;
    return authCookie;
  }
  const text = res.status === 200 ? await res.text() : '';
  if (/incorrect/i.test(text)) fail('TrainingPeaks rejected TP_USERNAME / TP_PASSWORD (incorrect username or password).');
  if (/verif|mfa|two.?factor|authenticator/i.test(text)) fail('This TrainingPeaks account requires multi-factor verification, so automatic login is impossible. Use TP_AUTH_COOKIE instead.');
  return fail(`TrainingPeaks login did not return a session (HTTP ${res.status}); it may require a captcha. Use TP_AUTH_COOKIE instead.`);
}

function loginOnce(username: string, password: string): Promise<string> {
  loginInFlight ??= login(username, password).finally(() => {
    loginInFlight = undefined;
  });
  return loginInFlight;
}

// fetch() rejects on network failure; surface that clearly (never include request headers/cookie).
async function safeFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new Error('Could not reach TrainingPeaks (network error). Try again shortly.');
  }
}

async function readBodySnippet(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return '';
  }
}

async function exchangeCookie(cookie: string): Promise<Session> {
  const res = await safeFetch(`${BASE_URL}/users/v3/token`, {
    headers: { Cookie: `Production_tpAuth=${cookie}`, Accept: 'application/json' },
  });
  if (res.status === 401 || res.status === 403) throw new TrainingPeaksAuthError(EXPIRED_MESSAGE);
  if (!res.ok) throw new Error(`TrainingPeaks token exchange failed: HTTP ${res.status} ${await readBodySnippet(res)}`);

  let data: any;
  try {
    data = await res.json();
  } catch {
    // An HTML login page instead of JSON means the cookie is no longer valid.
    throw new TrainingPeaksAuthError(EXPIRED_MESSAGE);
  }
  const accessToken: string | undefined = data?.token?.access_token;
  if (!data?.success || !accessToken) throw new TrainingPeaksAuthError(EXPIRED_MESSAGE);

  let athleteId: number | undefined = typeof data.athleteId === 'number' ? data.athleteId : undefined;
  if (athleteId === undefined) {
    const userRes = await safeFetch(`${BASE_URL}/users/v3/user`, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!userRes.ok) throw new Error(`TrainingPeaks user lookup failed: HTTP ${userRes.status}`);
    athleteId = ((await userRes.json()) as any)?.user?.userId;
  }
  if (typeof athleteId !== 'number') throw new Error('TrainingPeaks did not return an athlete id.');

  const expiresInSec = Number(data.token.expires_in) || 3600;
  return { token: accessToken, athleteId, expiresAt: Date.now() + expiresInSec * 1000 };
}

async function getSession(auth: TpAuth, forceRefresh = false): Promise<Session> {
  const hasCreds = !!(auth.username && auth.password);
  const staticCookie = auth.cookie?.trim() ? normalizeCookie(auth.cookie) : undefined;
  if (!staticCookie && !hasCreds) throw new TrainingPeaksAuthError(MISSING_MESSAGE);

  if (!forceRefresh && cache && Date.now() < cache.session.expiresAt - TOKEN_SAFETY_MARGIN_MS) return cache.session;

  // Candidate cookies, freshest first: last login (persisted), then the static secret.
  const stored = (await auth.store?.get().catch(() => undefined)) || undefined;
  const candidates = [...new Set([cache?.cookie, stored, staticCookie].filter((c): c is string => !!c))];

  let lastError: unknown;
  for (const cookie of candidates) {
    try {
      const session = await exchangeCookie(cookie);
      cache = { cookie, session };
      return session;
    } catch (e) {
      if (!(e instanceof TrainingPeaksAuthError)) throw e;
      lastError = e;
    }
  }

  if (hasCreds) {
    const cookie = await loginOnce(auth.username!, auth.password!);
    await auth.store?.set(cookie).catch(() => undefined);
    const session = await exchangeCookie(cookie);
    cache = { cookie, session };
    return session;
  }
  throw lastError ?? new TrainingPeaksAuthError(EXPIRED_MESSAGE);
}

async function tpFetch<T>(
  auth: TpAuth,
  path: (athleteId: number) => string,
  init?: { method?: 'GET' | 'POST'; body?: unknown }
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const session = await getSession(auth, attempt > 0);
    const res = await safeFetch(`${BASE_URL}${path(session.athleteId)}`, {
      method: init?.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${session.token}`,
        Accept: 'application/json',
        ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    if (res.status === 401) {
      // Cached bearer token may have been revoked: retry once with a fresh exchange.
      cache = undefined;
      continue;
    }
    if (res.status === 402) throw new TrainingPeaksPlanError('TrainingPeaks returned 402: this feature is not included in the account plan.');
    if (res.status === 403) throw new TrainingPeaksAuthError(EXPIRED_MESSAGE);
    if (res.status === 404) throw new Error('TrainingPeaks returned 404: resource not found (check the id/dates).');
    if (!res.ok) throw new Error(`TrainingPeaks request failed: HTTP ${res.status} ${await readBodySnippet(res)}`);
    return (await res.json()) as T;
  }
  throw new TrainingPeaksAuthError(EXPIRED_MESSAGE);
}

export interface TpWorkout {
  workoutId: number;
  workoutDay: string;
  title: string;
  workoutTypeValueId?: number;
  description?: string | null;
  coachComments?: string | null;
  athleteComments?: string | null;
  completed?: boolean | null;
  totalTimePlanned?: number | null; // hours
  totalTime?: number | null; // hours
  distancePlanned?: number | null; // meters
  distance?: number | null; // meters
  tssPlanned?: number | null;
  tssActual?: number | null;
  ifPlanned?: number | null;
  if?: number | null;
  powerAverage?: number | null;
  normalizedPowerActual?: number | null;
  heartRateAverage?: number | null;
  cadenceAverage?: number | null;
  elevationGain?: number | null;
  calories?: number | null;
  rpe?: number | null;
  feeling?: number | null;
  structure?: unknown;
  [key: string]: unknown;
}

export interface TpFitnessPoint {
  workoutDay: string;
  tssActual?: number | null;
  ctl: number;
  atl: number;
  tsb: number;
}

export function listWorkouts(auth: TpAuth, start: string, end: string): Promise<TpWorkout[]> {
  return tpFetch(auth, (id) => `/fitness/v6/athletes/${id}/workouts/${start}/${end}`);
}

export function getWorkout(auth: TpAuth, workoutId: number): Promise<TpWorkout> {
  return tpFetch(auth, (id) => `/fitness/v6/athletes/${id}/workouts/${workoutId}`);
}

// A POST, but purely a read: the reporting endpoint computes the series from the request's constants.
export function getFitness(auth: TpAuth, start: string, end: string): Promise<TpFitnessPoint[]> {
  return tpFetch(
    auth,
    (id) => `/fitness/v1/athletes/${id}/reporting/performancedata/${start}/${end}`,
    { method: 'POST', body: { atlConstant: 7, atlStart: 0, ctlConstant: 42, ctlStart: 0, workoutTypes: [] } }
  );
}

export function resetTrainingPeaksCache(): void {
  cache = undefined;
  lastLoginFailure = undefined;
  loginInFlight = undefined;
}
