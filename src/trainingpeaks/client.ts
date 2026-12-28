// Read-only TrainingPeaks client. Written from scratch against TrainingPeaks'
// web API; nagelflorian/trainingpeaks-mcp-server was used only as a reference
// for which endpoints exist (it ships without a LICENSE file, so none of its
// code is copied).
//
// Runtime-agnostic: uses global fetch only, so it runs in Node >=18 and in
// Cloudflare Workers. The TP_AUTH_COOKIE value is never logged or echoed.

const BASE_URL = 'https://tpapi.trainingpeaks.com';
const TOKEN_SAFETY_MARGIN_MS = 60_000;

export class TrainingPeaksAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrainingPeaksAuthError';
  }
}

const EXPIRED_MESSAGE =
  'TrainingPeaks session expired or TP_AUTH_COOKIE is invalid. Log in to app.trainingpeaks.com, copy the ' +
  '"Production_tpAuth" cookie from your browser DevTools (Application > Cookies) and update the TP_AUTH_COOKIE secret.';

const MISSING_MESSAGE =
  'TP_AUTH_COOKIE is not configured. Set it as a secret with the value of the "Production_tpAuth" cookie ' +
  'from a logged-in app.trainingpeaks.com session.';

interface Session {
  token: string;
  athleteId: number;
  expiresAt: number;
}

// Cached per isolate/process, keyed by a hash-free reference check: we only
// keep the cookie string to detect rotation, never expose it.
let cache: { cookie: string; session: Session } | undefined;

function normalizeCookie(raw: string): string {
  // Accept either the bare value or a pasted "Production_tpAuth=value" / full cookie header.
  const trimmed = raw.trim();
  const match = trimmed.match(/Production_tpAuth=([^;\s]+)/);
  return match ? match[1] : trimmed.replace(/^["']|["']$/g, '');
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

async function getSession(rawCookie: string | undefined, forceRefresh = false): Promise<Session> {
  if (!rawCookie || !rawCookie.trim()) throw new TrainingPeaksAuthError(MISSING_MESSAGE);
  const cookie = normalizeCookie(rawCookie);
  if (!forceRefresh && cache && cache.cookie === cookie && Date.now() < cache.session.expiresAt - TOKEN_SAFETY_MARGIN_MS) {
    return cache.session;
  }
  const session = await exchangeCookie(cookie);
  cache = { cookie, session };
  return session;
}

async function tpFetch<T>(
  cookie: string | undefined,
  path: (athleteId: number) => string,
  init?: { method?: 'GET' | 'POST'; body?: unknown }
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const session = await getSession(cookie, attempt > 0);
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

export function listWorkouts(cookie: string | undefined, start: string, end: string): Promise<TpWorkout[]> {
  return tpFetch(cookie, (id) => `/fitness/v6/athletes/${id}/workouts/${start}/${end}`);
}

export function getWorkout(cookie: string | undefined, workoutId: number): Promise<TpWorkout> {
  return tpFetch(cookie, (id) => `/fitness/v6/athletes/${id}/workouts/${workoutId}`);
}

// A POST, but purely a read: the reporting endpoint computes the series from the request's constants.
export function getFitness(cookie: string | undefined, start: string, end: string): Promise<TpFitnessPoint[]> {
  return tpFetch(
    cookie,
    (id) => `/fitness/v1/athletes/${id}/reporting/performancedata/${start}/${end}`,
    { method: 'POST', body: { atlConstant: 7, atlStart: 0, ctlConstant: 42, ctlStart: 0, workoutTypes: [] } }
  );
}

export function resetTrainingPeaksCache(): void {
  cache = undefined;
}
